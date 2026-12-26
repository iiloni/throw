import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  STARTER_STATUSES,
  tagWriteResponseSchema,
  updateTaskResponseSchema,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
// Every field an answer may have, so that a test sees one it does not expect.
const answerSchema = z.strictObject({
  ...tagWriteResponseSchema.shape,
  refused: updateTaskResponseSchema.shape.refused.optional(),
});
const document = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];
const number = expect.any(Number);

// A device sends a change again when the answer to it was lost. The server then names the
// transaction that made it, by which the device knows when it streams (ADR 0002).
describe.skipIf(!testPostgres)('a change that is sent again', { timeout: 30_000 }, () => {
  const database = `throw_replays_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let workspaceId: string;
  let projectId: string;
  let backlog: string;
  let active: string;
  let taskId: string;

  async function send(method: string, path: string, payload?: unknown) {
    const response = await app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${owner.token}`,
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    expect(response.ok, `${method} ${path}: ${await response.clone().text()}`).toBe(true);
    return answerSchema.parse(await response.json());
  }
  /** Sends it, and has it make the change. */
  async function change(method: string, path: string, payload?: unknown) {
    const answer = await send(method, path, payload);
    expect(answer.txid, `${method} ${path}`).toEqual(number);
    expect(answer).not.toHaveProperty('appliedTxid');
    return answer.txid!;
  }

  const project = (id: string, key: string) => ({
    id,
    workspaceId,
    key,
    name: key,
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses: STARTER_STATUSES.map((starter) => ({
      ...starter,
      id: uuidv7(),
      position: 'a0',
      isDefault: true,
    })),
  });
  const task = (id: string, more: object = {}) => ({
    id,
    projectId,
    title: 'Call the dentist',
    description: null,
    descriptionVersion: null,
    position: 'a0',
    parentId: null,
    ...more,
  });
  const tag = (id: string, name: string) => ({
    id,
    projectId,
    name,
    parentId: null,
    color: null,
    icon: null,
  });
  const reminder = {
    kind: 'time',
    startsAt: '2090-05-01T09:00',
    timeZone: null,
    recurrence: null,
    snoozedUntil: null,
  };
  /** An update of the task, which the server knows again by its change id. */
  const update = (changes: object) => ({ changeId: uuidv7(), changes });
  const patchTask = (payload: object) => send('PATCH', `tasks/${taskId}`, payload);

  beforeAll(async () => {
    control = postgres(testPostgres!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(testPostgres!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    const { env } = await import('../env');
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    env.REGISTRATION = 'open';
    const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ name: 'Ada', email: 'ada@example.com', password: 'password123' }),
    });
    expect(response.status).toBe(200);
    owner = {
      ...signupResponse.parse(await response.json()).user,
      token: response.headers.get('set-auth-token')!,
    };
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    projectId = uuidv7();
    const first = project(projectId, 'REP');
    const status = (category: string) =>
      first.statuses.find((each) => each.category === category)!.id;
    backlog = status('backlog');
    active = status('active');
    await change('POST', 'projects', first);
  }, 60_000);
  beforeEach(async () => {
    taskId = uuidv7();
    await change('POST', 'tasks', task(taskId));
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('names the transaction of an edit, also once the task was changed again', async () => {
    const version = uuidv7();
    const edit = update({
      description: { before: null, after: { version, document: document('Mine') } },
    });
    const { txid: made } = await patchTask(edit);
    const again = { txid: null, appliedTxid: made, refused: [] };
    expect(await patchTask(edit)).toEqual(again);

    const theirs = { version: uuidv7(), document: document('Theirs') };
    await patchTask(update({ description: { before: version, after: theirs } }));
    expect(await patchTask(edit)).toEqual(again);
    const [row] = await sql`SELECT description FROM tasks WHERE id = ${taskId}`;
    expect(row!.description).toEqual(theirs.document);
  });

  it('names that of a move, which leaves nothing else in the task’s log', async () => {
    const move = update({
      position: { after: 'a5', statusId: backlog, priority: 3, parentId: null },
    });
    const { txid: made } = await patchTask(move);
    expect(made).toEqual(number);
    expect(await patchTask(move)).toEqual({ txid: null, appliedTxid: made, refused: [] });
  });

  it('names none for an edit that changed nothing, or was refused', async () => {
    const same = update({ title: { before: 'Call the dentist', after: 'Call the dentist' } });
    const stale = update({ title: { before: 'Something else', after: 'Mine' } });
    const late = update({
      position: { after: 'a7', statusId: active, priority: 3, parentId: null },
    });
    for (const edit of [same, stale, late]) {
      const first = await patchTask(edit);
      expect(first.txid).toBeNull();
      expect(await patchTask(edit)).toEqual(first);
    }
    expect((await patchTask(stale)).refused).toEqual([{ field: 'title', reason: 'stale' }]);

    // Of one that was refused in part, the rest streams.
    const both = update({
      title: { before: 'Something else', after: 'Mine' },
      statusId: { before: backlog, after: active },
    });
    const { txid: made, refused } = await patchTask(both);
    expect(refused).toEqual([{ field: 'title', reason: 'stale' }]);
    expect(await patchTask(both)).toEqual({ txid: null, appliedTxid: made, refused });
  });

  it('tells a task’s tags from the task, which stream apart', async () => {
    const tagId = uuidv7();
    await change('POST', 'tags', tag(tagId, 'Urgent'));
    const add = update({ secondaryTags: [{ tagId, present: true }] });
    const { txid, secondaryTagsTxid: tagged } = await patchTask(add);
    expect([txid, tagged]).toEqual([null, number]);
    const again = { txid: null, appliedSecondaryTagsTxid: tagged, refused: [] };
    expect(await patchTask(add)).toEqual(again);
    // It was there already, so this one writes no row.
    const more = update({ secondaryTags: [{ tagId, present: true }] });
    expect(await patchTask(more)).toEqual({ txid: null, refused: [] });
    expect(await patchTask(more)).toEqual({ txid: null, refused: [] });
    await patchTask(update({ secondaryTags: [{ tagId, present: false }] }));
    expect(await patchTask(add)).toEqual(again);
  });

  it('names the transaction that made a task, also once it was changed', async () => {
    const tagId = uuidv7();
    await change('POST', 'tags', tag(tagId, 'Later'));
    const plain = task(uuidv7());
    const tagged = task(uuidv7(), { secondaryTagIds: [tagId] });
    const made = await change('POST', 'tasks', plain);
    const { txid: both } = await send('POST', 'tasks', tagged);
    for (const { id } of [plain, tagged])
      await send(
        'PATCH',
        `tasks/${id}`,
        update({ title: { before: plain.title, after: 'Theirs' } }),
      );
    expect(await send('POST', 'tasks', plain)).toEqual({ txid: null, appliedTxid: made });
    expect(await send('POST', 'tasks', tagged)).toEqual({
      txid: null,
      appliedTxid: both,
      appliedSecondaryTagsTxid: both,
    });
  });

  it('names the last writer of a comment, which has the change or something newer', async () => {
    const id = uuidv7();
    const comment = { id, taskId, body: document('One') };
    const created = await change('POST', 'comments', comment);
    expect(await send('POST', 'comments', comment)).toEqual({ txid: null, appliedTxid: created });
    const edit = { body: document('Two') };
    const edited = await change('PATCH', `comments/${id}`, edit);
    expect(await send('PATCH', `comments/${id}`, edit)).toEqual({
      txid: null,
      appliedTxid: edited,
    });
    expect(await send('POST', 'comments', comment)).toEqual({ txid: null, appliedTxid: edited });

    // A replay writes nothing, or it would name a transaction that never streams.
    const [row] = await sql`SELECT xmin::text FROM comments WHERE id = ${id}`;
    expect(Number(row!.xmin)).toBe(edited);
  });

  it('names that of a reaction or relation, unless its row has another id', async () => {
    const commentId = uuidv7();
    await change('POST', 'comments', { id: commentId, taskId, body: document('One') });
    const other = uuidv7();
    await change('POST', 'tasks', task(other));
    const creates = [
      ['comment-reactions', { commentId, emoji: '👍' }],
      ['task-relations', { sourceTaskId: taskId, targetTaskId: other, kind: 'blocks' }],
    ] as const;
    for (const [path, fields] of creates) {
      const body = { id: uuidv7(), ...fields };
      const made = await change('POST', path, body);
      expect(await send('POST', path, body)).toEqual({ txid: null, appliedTxid: made });
      expect(await send('POST', path, { ...body, id: uuidv7() })).toEqual({ txid: null });
      await change('DELETE', `${path}/${body.id}`);
      expect(await send('DELETE', `${path}/${body.id}`)).toEqual({ txid: null });
    }
    // One that was removed since is not made again, and has no row to stream.
    const [relation] = await sql`SELECT changes FROM task_activity
      WHERE task_id = ${taskId} AND kind = 'updated' LIMIT 1`;
    const id = relation!.changes[0].relationId;
    expect(await send('POST', 'task-relations', { id, ...creates[1][1] })).toEqual({ txid: null });
  });

  it('names that of a tag, a status and a workspace', async () => {
    const [tagId, statusId, second] = [uuidv7(), uuidv7(), uuidv7()] as const;
    const rows = [
      ['tags', tag(tagId, 'Home'), { name: 'House' }],
      [
        'statuses',
        {
          id: statusId,
          projectId,
          name: 'Waiting',
          category: 'active',
          position: 'a5',
          isDefault: false,
        },
        { color: 'teal' },
      ],
      ['workspaces', { id: second, name: 'Garden', position: 'a1' }, { name: 'Yard' }],
    ] as const;
    for (const [path, body, edit] of rows) {
      const created = await change('POST', path, body);
      expect(await send('POST', path, body), path).toEqual({ txid: null, appliedTxid: created });
      const edited = await change('PATCH', `${path}/${body.id}`, edit);
      const again = { txid: null, appliedTxid: edited };
      expect(await send('PATCH', `${path}/${body.id}`, edit), path).toEqual(again);
      expect(await send('POST', path, body), path).toEqual(again);
    }
  });

  it('names the transaction that made a project and its statuses, not of its last task', async () => {
    const body = project(uuidv7(), 'NEW');
    const made = await change('POST', 'projects', body);
    await change('POST', 'tasks', { ...task(uuidv7()), projectId: body.id });
    await change('PATCH', `projects/${body.id}`, { name: 'Newer' });
    expect(await send('POST', 'projects', body)).toEqual({ txid: null, appliedTxid: made });
    // An edit is made again, as before, and streams (docs/rules/server.md).
    await change('PATCH', `projects/${body.id}`, { name: 'Newer' });
  });

  it('names that of a reminder, unless a new time zone wrote it last', async () => {
    const zone = (timeZone: string) =>
      app.request('http://localhost:3000/api/reminders/time-zone', {
        method: 'PUT',
        headers: {
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${owner.token}`,
        },
        body: JSON.stringify({ timeZone, changed: true }),
      });
    const fixedTask = uuidv7();
    await change('POST', 'tasks', task(fixedTask));
    const [floating, fixed] = [`reminders/${taskId}`, `reminders/${fixedTask}`];
    const inZone = { ...reminder, timeZone: 'UTC' };
    const made = await change('PUT', floating, reminder);
    const madeFixed = await change('PUT', fixed, inZone);
    // No zone is known yet, so none can have changed.
    expect(await send('PUT', floating, reminder)).toEqual({ txid: null, appliedTxid: made });

    expect((await zone('Asia/Tokyo')).status).toBe(200);
    const [row] = await sql`SELECT xmin::text FROM reminders WHERE task_id = ${taskId}`;
    expect(Number(row!.xmin)).toBeGreaterThan(made);
    expect(await send('PUT', floating, reminder)).toEqual({ txid: null });
    expect(await send('PUT', fixed, inZone)).toEqual({ txid: null, appliedTxid: madeFixed });

    // A snooze that was over by the time it was sent was never set, so nothing has it.
    const spent = { ...inZone, snoozedUntil: new Date(Date.now() - 1000).toISOString() };
    expect(await send('PUT', fixed, spent)).toEqual({ txid: null });

    const later = { ...reminder, startsAt: '2090-05-02T09:00' };
    const moved = await change('PUT', floating, later);
    expect(await send('PUT', floating, later)).toEqual({ txid: null, appliedTxid: moved });
  });

  it('names none for what was deleted already', async () => {
    const [tagId, commentId] = [uuidv7(), uuidv7()] as const;
    await change('POST', 'tags', tag(tagId, 'Gone'));
    await change('POST', 'comments', { id: commentId, taskId, body: document('Gone') });
    await change('PUT', `reminders/${taskId}`, reminder);
    for (const path of [`tags/${tagId}`, `comments/${commentId}`, `reminders/${taskId}`]) {
      await change('DELETE', path);
      expect(await send('DELETE', path), path).toEqual({ txid: null });
    }
    await patchTask(update({ trashed: { before: false, after: true } }));
    await change('DELETE', `tasks/${taskId}`);
    expect(await send('DELETE', `tasks/${taskId}`)).toEqual({ txid: null });
  });
});

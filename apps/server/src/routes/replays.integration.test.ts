import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  attachmentWriteSchema,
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

vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => true }));

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
// Every field an answer may have, so that a test sees one it does not expect.
const answerSchema = z.strictObject({
  ...tagWriteResponseSchema.shape,
  refused: updateTaskResponseSchema.shape.refused.optional(),
  state: attachmentWriteSchema.shape.state.optional(),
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
  let files: string;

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
    files = await mkdtemp(join(tmpdir(), 'throw-replays-'));
    vi.stubEnv('ATTACHMENTS_DIR', files);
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
    if (files) await rm(files, { recursive: true });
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

  // The app gives up a request that gets no answer and sends it again, so the first copy can arrive
  // after a newer change. It does so only where that copy changes nothing (`signalFor` in the app's
  // `collections.ts`). Any other kind is waited for, and these say why.
  describe('and whose first copy arrives after a newer one', () => {
    /** Everything that a write can change. */
    async function everything() {
      const tables = [
        'workspaces',
        'projects',
        'statuses',
        'tags',
        'tasks',
        'task_tags',
        'task_relations',
        'task_activity',
        'comments',
        'comment_reactions',
        'task_comment_reads',
        'task_notifications',
        'reminders',
        'attachments',
      ];
      const rows = tables.map(
        (name) => sql`SELECT xmin::text, * FROM ${sql(name)} ORDER BY xmin::text, 2`,
      );
      return Promise.all(rows);
    }
    const attempt = async (method: string, path: string, payload?: unknown) => {
      const response = await app.request(`http://localhost:3000/api/${path}`, {
        method,
        headers: {
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
          Authorization: `Bearer ${owner.token}`,
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return response.status;
    };
    const comment = async (text = 'One') => {
      const id = uuidv7();
      await change('POST', 'comments', { id, taskId, body: document(text) });
      return id;
    };

    it.each([
      [
        'title',
        { before: 'Call the dentist', after: 'Old' },
        { before: 'Old', after: 'Call the dentist' },
      ],
      ['priority', { before: 3, after: 1 }, { before: 1, after: 3 }],
      ['size', { before: null, after: 2 }, { before: 2, after: null }],
      ['trashed', { before: false, after: true }, { before: true, after: false }],
    ])(
      'changes nothing: a task’s %s, also once that is as it was before',
      async (field, old, back) => {
        const first = update({ [field]: old });
        await patchTask(first);
        await patchTask(update({ [field]: back }));
        const before = await everything();
        expect(await patchTask(first)).toMatchObject({ txid: null });
        expect(await everything()).toEqual(before);
      },
    );

    it('changes nothing: a task’s move, parent, text and tags', async () => {
      const [parentId, tagId, version] = [uuidv7(), uuidv7(), uuidv7()] as const;
      await change('POST', 'tasks', task(parentId));
      await change('POST', 'tags', tag(tagId, `Late ${tagId}`));
      const place = (statusId: string, after: string) => ({
        after,
        statusId,
        priority: 3,
        parentId: null,
      });
      const pairs = [
        [
          { statusId: { before: backlog, after: active }, position: place(active, 'a4') },
          { statusId: { before: active, after: backlog }, position: place(backlog, 'a0') },
        ],
        [{ position: place(backlog, 'a6') }, { position: place(backlog, 'a0') }],
        [
          { parentId: { before: null, after: parentId } },
          { parentId: { before: parentId, after: null } },
        ],
        [
          { primaryTagId: { before: null, after: tagId } },
          { primaryTagId: { before: tagId, after: null } },
        ],
        [
          { secondaryTags: [{ tagId, present: true }] },
          { secondaryTags: [{ tagId, present: false }] },
        ],
        [
          { description: { before: null, after: { version, document: document('Old') } } },
          {
            description: {
              before: version,
              after: { version: uuidv7(), document: document('New') },
            },
          },
        ],
      ];
      for (const [old, back] of pairs) {
        const first = update(old!);
        await patchTask(first);
        await patchTask(update(back!));
        const before = await everything();
        expect(await patchTask(first)).toMatchObject({ txid: null });
        expect(await everything()).toEqual(before);
      }
    });

    it('changes nothing: a task’s edit that was refused, though it would apply by now', async () => {
      const edit = update({ title: { before: 'Something else', after: 'Mine' } });
      expect((await patchTask(edit)).refused).toEqual([{ field: 'title', reason: 'stale' }]);
      await patchTask(update({ title: { before: 'Call the dentist', after: 'Something else' } }));
      const before = await everything();
      await patchTask(edit);
      expect(await everything()).toEqual(before);
    });

    it('changes nothing: a deleted comment, reaction, relation, tag or workspace', async () => {
      const [other, tagId, relationId, reactionId, garden] = [
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
      ] as const;
      const commentId = await comment();
      await change('POST', 'tasks', task(other));
      const named = tag(tagId, `Gone ${tagId}`);
      const relation = { sourceTaskId: taskId, targetTaskId: other, kind: 'blocks' };
      const reaction = { commentId, emoji: '🎉' };
      await change('POST', 'tags', named);
      await change('POST', 'workspaces', { id: garden, name: 'Garden', position: 'a1' });
      await change('POST', 'task-relations', { id: relationId, ...relation });
      await change('POST', 'comment-reactions', { id: reactionId, ...reaction });
      // What is made again has an id of its own.
      const newer: [string, () => Promise<unknown>][] = [
        [
          `comment-reactions/${reactionId}`,
          () => change('POST', 'comment-reactions', { id: uuidv7(), ...reaction }),
        ],
        [`comments/${commentId}`, () => comment()],
        [
          `task-relations/${relationId}`,
          () => change('POST', 'task-relations', { id: uuidv7(), ...relation }),
        ],
        [`tags/${tagId}`, () => change('POST', 'tags', { ...named, id: uuidv7() })],
        [
          `workspaces/${garden}`,
          () => change('POST', 'workspaces', { id: uuidv7(), name: 'Garden', position: 'a1' }),
        ],
      ];
      for (const [path, again] of newer) {
        await change('DELETE', path);
        await again();
        const before = await everything();
        expect(await send('DELETE', path), path).toEqual({ txid: null });
        expect(await everything(), path).toEqual(before);
      }
    });

    it('changes nothing: what was read, also once there is more', async () => {
      await comment();
      const [newest] = await sql`SELECT max(created_at) AS at FROM comments`;
      const at = new Date(newest!.at).toISOString();
      const notice = (at: string) => sql`INSERT INTO task_notifications
        (user_id, task_id, workspace_id, project_id, last_event_at, kinds, latest_kind,
         latest_actor, latest_summary)
        VALUES (${owner.id}, ${taskId}, ${workspaceId}, ${projectId}, ${at}, '["comment"]',
         'comment', '{}', '{}')
        ON CONFLICT (user_id, task_id) DO UPDATE SET last_event_at = ${at}`;
      await notice(at);
      const reads = [
        ['comment-reads', { reads: [{ taskId, readAt: at }] }],
        ['notifications/read', [{ taskId, readAt: at }]],
        ['notifications/read', { workspaceId, before: at }],
      ] as const;
      for (const [path, body] of reads) await send('POST', path, body);
      await comment('Two');
      await notice(new Date().toISOString());
      const before = await everything();
      for (const [path, body] of reads)
        expect(await send('POST', path, body), path).toEqual({ txid: null });
      expect(await everything()).toEqual(before);
    });

    // Each time the first copy arrives after the change that follows it here.
    const undoes = async (
      [method, path, body]: [string, string, unknown?],
      ...newer: [string, string, unknown?][]
    ) => {
      await send(method, path, body);
      for (const each of newer) await send(...each);
      const before = await everything();
      expect(await attempt(method, path, body), `${method} ${path}`).toBeLessThan(300);
      expect(await everything(), `${method} ${path}`).not.toEqual(before);
    };

    it('undoes the newer one: whatever is made and then deleted', async () => {
      const [made, tagId, statusId, garden, commentId, mine] = [
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
        uuidv7(),
      ] as const;
      const status = {
        id: statusId,
        projectId,
        name: 'Late',
        category: 'active',
        position: 'a7',
        isDefault: false,
      };
      const board = project(uuidv7(), 'LATE');
      const kept = await comment();
      const rows: [string, { id: string }][] = [
        ['tags', tag(tagId, `Back ${tagId}`)],
        ['statuses', status],
        ['workspaces', { id: garden, name: 'Shed', position: 'a2' } as { id: string }],
        ['comments', { id: commentId, taskId, body: document('One') } as { id: string }],
        ['comment-reactions', { id: mine, commentId: kept, emoji: '👀' } as { id: string }],
      ];
      for (const [path, body] of rows)
        await undoes(['POST', path, body], ['DELETE', `${path}/${body.id}`]);
      await undoes(
        ['POST', 'tasks', task(made)],
        ['PATCH', `tasks/${made}`, update({ trashed: { before: false, after: true } })],
        ['DELETE', `tasks/${made}`],
      );
      await undoes(
        ['POST', 'projects', board],
        ['PATCH', `projects/${board.id}`, { trashed: true }],
        ['DELETE', `projects/${board.id}`],
      );
    });

    it('undoes the newer one: an edit that carries no id', async () => {
      const tagId = uuidv7();
      await change('POST', 'tags', tag(tagId, `Edit ${tagId}`));
      const edits: [string, object, object][] = [
        [`comments/${await comment()}`, { body: document('Old') }, { body: document('New') }],
        [`tags/${tagId}`, { name: `Old ${tagId}` }, { name: `New ${tagId}` }],
        [`statuses/${active}`, { color: 'teal' }, { color: 'red' }],
        [`projects/${projectId}`, { name: 'Old' }, { name: 'New' }],
        [`workspaces/${workspaceId}`, { name: 'Old' }, { name: 'New' }],
      ];
      for (const [path, old, newer] of edits)
        await undoes(['PATCH', path, old], ['PATCH', path, newer]);
      const path = `reminders/${taskId}`;
      await undoes(['PUT', path, reminder], ['DELETE', path]);
      await undoes(['DELETE', path], ['PUT', path, reminder]);
    });

    it('undoes the newer one: a file’s name and its removal', async () => {
      const id = uuidv7();
      const file = { id, taskId, name: 'a.txt', mimeType: 'text/plain', size: 4 };
      await change('POST', 'attachments', file);
      const path = `attachments/${id}`;
      await undoes(['PATCH', path, { name: 'old.txt' }], ['PATCH', path, { name: 'new.txt' }]);
      await undoes(['DELETE', path], ['POST', `${path}/restore`]);
    });

    it('undoes the newer one: a deletion for good of what was restored meanwhile', async () => {
      const trashed = (before: boolean) => update({ trashed: { before, after: !before } });
      await undoes(['DELETE', `tasks/${taskId}`], ['PATCH', `tasks/${taskId}`, trashed(false)]);
      const board = project(uuidv7(), 'BACK');
      await change('POST', 'projects', board);
      const path = `projects/${board.id}`;
      await undoes(['DELETE', path], ['PATCH', path, { trashed: true }]);
    });

    it('undoes the newer one: a status whose deletion was refused', async () => {
      const id = uuidv7();
      await change('POST', 'statuses', {
        id,
        projectId,
        name: 'Used',
        category: 'active',
        position: 'a8',
        isDefault: false,
      });
      await patchTask(update({ statusId: { before: backlog, after: id } }));
      expect(await attempt('DELETE', `statuses/${id}`)).toBe(409);
      await patchTask(update({ statusId: { before: id, after: backlog } }));
      await change('PATCH', `statuses/${id}`, { name: 'Kept' });
      expect(await attempt('DELETE', `statuses/${id}`)).toBe(200);
      expect(await sql`SELECT id FROM statuses WHERE id = ${id}`).toEqual([]);
    });

    it('undoes the newer one: a relation that was there under another id', async () => {
      const [other, theirs, mine] = [uuidv7(), uuidv7(), uuidv7()] as const;
      await change('POST', 'tasks', task(other));
      const pair = { sourceTaskId: taskId, targetTaskId: other, kind: 'blocks' };
      await change('POST', 'task-relations', { id: theirs, ...pair });
      await undoes(
        ['POST', 'task-relations', { id: mine, ...pair }],
        ['DELETE', `task-relations/${theirs}`],
      );
    });
  });
});

import { createHmac, randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  githubConnectionSecretResponseSchema,
  STARTER_STATUSES,
  type TaskChanges,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });

// Run inside the worktree stack. Each suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)('parent completion against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_parents_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let workspaceId: string;
  let projectId: string;
  let backlog: string;
  let active: string;
  let done: string;
  let cancelled: string;

  function request(path: string, method = 'GET', body?: unknown) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${owner.token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function ok(response: Response, status = 200) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response;
  }
  async function task(
    title: string,
    { parentId = null as string | null, statusId = active, id = uuidv7() } = {},
  ) {
    await ok(
      await request('tasks', 'POST', {
        id,
        projectId,
        title,
        statusId,
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId,
      }),
      201,
    );
    return id;
  }
  /** A parent in progress, and a subtask in each status. */
  async function family(...statusIds: string[]) {
    const parent = await task('Parent');
    const children: string[] = [];
    for (const statusId of statusIds)
      children.push(await task('Child', { parentId: parent, statusId }));
    return { parent, children };
  }
  async function status(name: string, category: string, isDefault = false, position = 'a1') {
    const id = uuidv7();
    await ok(
      await request('statuses', 'POST', { id, projectId, name, category, position, isDefault }),
      201,
    );
    return id;
  }
  const row = async (id: string) =>
    (
      await sql`SELECT status_id, closed_at, deleted_at, parent_id, position FROM tasks WHERE id = ${id}`
    )[0]!;
  const statusOf = async (id: string) => (await row(id)).status_id as string;
  const update = (id: string, changes: TaskChanges, changeId = uuidv7()) =>
    request(`tasks/${id}`, 'PATCH', { changeId, changes });
  async function move(id: string, after: string) {
    await ok(await update(id, { statusId: { before: await statusOf(id), after } }));
  }
  const trash = async (id: string, after = true) =>
    ok(await update(id, { trashed: { before: !after, after } }));
  const log = (id: string) =>
    sql`SELECT user_id, via_token_name, via_token_id, via_agent_id, kind, changes FROM task_activity
        WHERE task_id = ${id} AND kind = 'updated' ORDER BY txid, feed_order, id`;
  async function receiver(ignoreTokenWrites = false) {
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, ${projectId}, 'Receiver', 'https://example.com', 'x', ${ignoreTokenWrites})`;
  }
  /** The tasks whose changes the log holds, in the order they were recorded. */
  const recorded = async () =>
    (
      await sql`SELECT task_id FROM task_activity
        WHERE project_id = ${projectId} AND kind = 'updated' ORDER BY txid, feed_order, id`
    ).map(({ task_id }) => task_id as string);
  /** The deliveries queued for the project's webhooks, in no particular order. */
  async function deliveries() {
    const rows = await sql`SELECT d.payload FROM webhook_deliveries d
      JOIN webhooks w ON w.id = d.webhook_id WHERE w.project_id = ${projectId}`;
    return rows.map(({ payload }) => payload);
  }
  const statusItem = (previous: string, requested: string) => ({
    field: 'statusId',
    previous,
    requested,
    previousName: 'In progress',
    requestedName: 'Done',
    applied: true,
  });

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
      body: JSON.stringify({
        name: 'Owner',
        email: `${randomUUID()}@example.com`,
        password: 'password123',
      }),
    });
    owner = {
      ...signupResponse.parse(await (await ok(response)).json()).user,
      token: response.headers.get('set-auth-token')!,
    };
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
  }, 60_000);
  beforeEach(async () => {
    projectId = uuidv7();
    const ids = STARTER_STATUSES.map(() => uuidv7());
    [backlog, active, done, cancelled] = ids as [string, string, string, string];
    await ok(
      await request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key: 'THR',
        name: 'Parents',
        color: 'teal',
        icon: null,
        position: 'a0',
        statuses: STARTER_STATUSES.map((starter, i) => ({
          ...starter,
          id: ids[i],
          position: 'a0',
          isDefault: true,
        })),
      }),
      201,
    );
  });
  // Keys are unique in a workspace, so each test gives its project's up.
  let retired = 0;
  afterEach(async () => {
    await sql`UPDATE projects SET key = ${`Z${++retired}`} WHERE id = ${projectId}`;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('completes the parent with its last open subtask, with its own entry and webhook', async () => {
    const { parent, children } = await family(active, backlog);
    await receiver();
    await move(children[0]!, done);
    expect(await row(parent)).toMatchObject({ status_id: active, closed_at: null });
    expect(await log(parent)).toHaveLength(0);

    const changeId = uuidv7();
    const changes = { statusId: { before: backlog, after: done } };
    const response = await (await ok(await update(children[1]!, changes, changeId))).json();
    expect(response).toMatchObject({ txid: expect.any(Number), refused: [] });
    const completed = await row(parent);
    expect(completed).toMatchObject({ status_id: done, position: 'a0' });
    expect(completed.closed_at).not.toBeNull();
    const entries = await log(parent);
    expect(entries).toMatchObject([
      { user_id: owner.id, via_token_name: null, changes: [statusItem(active, done)] },
    ]);
    // The device waits for one transaction, which holds both rows and entries.
    const txids = await sql`SELECT DISTINCT txid::text FROM task_activity
      WHERE task_id IN (${parent}, ${children[1]!}) AND kind = 'updated'`;
    expect(txids).toHaveLength(1);
    const sent = await deliveries();
    expect(sent.map(({ taskId }) => taskId).sort()).toEqual([...children, parent].sort());
    expect(await recorded()).toEqual([children[0], children[1], parent]);
    expect(sent.find(({ taskId }) => taskId === parent)).toMatchObject({
      event: 'task.updated',
      taskKey: 'THR-1',
      actor: { kind: 'user' },
      changedFields: ['statusId'],
      statusTo: { id: done, name: 'Done', category: 'done' },
    });

    // A resend does nothing more.
    expect(await (await ok(await update(children[1]!, changes, changeId))).json()).toMatchObject({
      txid: null,
    });
    expect(await log(parent)).toHaveLength(1);
    expect(await deliveries()).toHaveLength(3);
  });

  it('completes the parent of an agent’s write, as that agent', async () => {
    const { moveTaskTool } = await import('../mcp/write');
    const tokenId = uuidv7();
    const viaAgentId = uuidv7();
    const actor = {
      userId: owner.id,
      workspaceId,
      viaTokenName: 'Agent',
      tokenId,
      viaAgentId,
      agentName: 'Agent',
      access: 'full' as const,
      projectIds: null,
    };
    const { parent, children } = await family(active);
    await receiver(true);
    await moveTaskTool(actor, {
      task: children[0]!,
      before: { statusId: active, priority: 3, parentId: parent },
      statusId: done,
    });
    expect(await statusOf(parent)).toBe(done);
    expect(await log(parent)).toMatchObject([
      {
        user_id: owner.id,
        via_token_name: 'Agent',
        via_token_id: tokenId,
        via_agent_id: viaAgentId,
      },
    ]);
    // The webhook ignores agents' writes, and the completion is one.
    expect(await deliveries()).toEqual([]);
  });

  it('lets an agent change a parent in one write, as the app does (THR-288)', async () => {
    const { updateTaskTool } = await import('../mcp/write');
    const { mcpTools } = await import('@throw/shared');
    const actor = {
      userId: owner.id,
      workspaceId,
      viaTokenName: 'Agent',
      tokenId: uuidv7(),
      viaAgentId: uuidv7(),
      agentName: 'Agent',
      access: 'full' as const,
      projectIds: null,
    };
    const keyOf = async (id: string) =>
      `THR-${(await sql`SELECT number FROM tasks WHERE id = ${id}`)[0]!.number}`;
    const reparent = (id: string, before: string | null, after: string | null) =>
      updateTaskTool(
        actor,
        mcpTools.update_task.input.parse({ task: id, changes: { parentId: { before, after } } }),
      );

    // Moved out of its parent by key, the last open subtask completes the parent it leaves,
    // and lands after the new parent's subtasks.
    const { parent, children } = await family(done, active);
    const other = await family(active);
    const moved = await reparent(children[1]!, await keyOf(parent), await keyOf(other.parent));
    expect(moved.changes).toEqual([
      { field: 'parentId', previous: parent, requested: other.parent, applied: true },
    ]);
    expect(moved.notice).toBeUndefined();
    expect(await statusOf(parent)).toBe(done);
    expect((await row(children[1]!)).parent_id).toBe(other.parent);
    expect((await row(children[1]!)).position > (await row(other.children[0]!)).position).toBe(
      true,
    );

    // Made top-level, it goes to the top of its priority in its status.
    const top = await task('Top');
    await reparent(children[1]!, other.parent, null);
    expect((await row(children[1]!)).parent_id).toBeNull();
    expect((await row(children[1]!)).position < (await row(top)).position).toBe(true);

    // A stale before is the conflict rule's, reported in changes.
    const stale = await reparent(children[1]!, other.parent, parent);
    expect(stale.changes).toEqual([expect.objectContaining({ applied: false, reason: 'stale' })]);

    // Refusals say why.
    await expect(reparent(top, null, other.children[0]!)).rejects.toThrow('is a subtask');
    await expect(reparent(other.parent, null, top)).rejects.toThrow('has subtasks of its own');
    await expect(reparent(top, null, top)).rejects.toThrow('its own parent');
    const binned = await task('Binned');
    await trash(binned);
    await expect(reparent(top, null, binned)).rejects.toThrow('is in the trash');
    await expect(reparent(top, null, 'THR-9999')).rejects.toThrow('not found');
    expect((await row(top)).parent_id).toBeNull();

    // A closed parent takes open work, and the result says it is closed.
    const closed = await reparent(top, null, parent);
    expect((await row(top)).parent_id).toBe(parent);
    expect(closed.notice).toContain(`${await keyOf(parent)} is already closed (Done)`);

    // A retry is answered as the first time, whatever happened to the parents since.
    const operationId = uuidv7();
    const nest = mcpTools.update_task.input.parse({
      task: top,
      operationId,
      changes: { parentId: { before: parent, after: other.parent } },
    });
    const first = await updateTaskTool(actor, nest);
    await trash(other.parent);
    expect((await updateTaskTool(actor, nest)).changes).toEqual(first.changes);
  });

  it('refuses a parent in the trash, which would hide the task with it (THR-288)', async () => {
    const binned = await task('Binned');
    await trash(binned);
    const loose = await task('Loose');
    const response = await ok(await update(loose, { parentId: { before: null, after: binned } }));
    expect(await response.json()).toMatchObject({
      refused: [{ field: 'parentId', reason: 'invalid' }],
    });
    expect((await row(loose)).parent_id).toBeNull();
  });

  it('tells an agent creating a subtask that its parent is closed (THR-288)', async () => {
    const { createTaskTool } = await import('../mcp/write');
    const { mcpTools } = await import('@throw/shared');
    const actor = {
      userId: owner.id,
      workspaceId,
      viaTokenName: 'Agent',
      tokenId: uuidv7(),
      viaAgentId: uuidv7(),
      agentName: 'Agent',
      access: 'full' as const,
      projectIds: null,
    };
    const create = (input: object) =>
      createTaskTool(actor, mcpTools.create_task.input.parse({ projectId, ...input }));
    const parent = await task('Shipped epic', { statusId: done });
    const open = await create({ title: 'Follow-up', parent });
    expect(open.notice).toMatch(/is already closed \(Done\)\. THR-\d+ is open/);
    const finished = await create({ title: 'Also done', parent, statusId: done });
    expect(finished.notice).toBeUndefined();
    const live = await task('Live epic');
    expect((await create({ title: 'Child', parent: live })).notice).toBeUndefined();
  });

  it('counts cancelled subtasks as finished, and needs one done', async () => {
    const mixed = await family(done, active);
    await move(mixed.children[1]!, cancelled);
    expect(await statusOf(mixed.parent)).toBe(done);

    const last = await family(cancelled, active);
    await move(last.children[1]!, done);
    expect(await statusOf(last.parent)).toBe(done);

    const dropped = await family(cancelled, active);
    await move(dropped.children[1]!, cancelled);
    expect(await row(dropped.parent)).toMatchObject({ status_id: active, closed_at: null });
    expect(await log(dropped.parent)).toHaveLength(0);
  });

  it('leaves trashed subtasks out, and completes when the last open one is trashed', async () => {
    const rest = await family(done, active);
    await receiver();
    await trash(rest.children[1]!);
    expect(await statusOf(rest.parent)).toBe(done);
    expect((await deliveries()).map(({ kind }) => kind).sort()).toEqual(['trashed', 'updated']);

    const skipped = await family(active, active);
    await trash(skipped.children[0]!);
    expect(await statusOf(skipped.parent)).toBe(active);
    await move(skipped.children[1]!, done);
    expect(await statusOf(skipped.parent)).toBe(done);

    // A done subtask in the trash is not one that is done.
    const gone = await family(done, active);
    await trash(gone.children[0]!);
    await trash(gone.children[1]!);
    expect(await statusOf(gone.parent)).toBe(active);
    // Closing one in the trash finishes nothing.
    await move(gone.children[1]!, done);
    expect(await statusOf(gone.parent)).toBe(active);
  });

  it('completes the parent an open subtask is moved out of', async () => {
    const { parent, children } = await family(done, active);
    const other = await task('Other');
    await ok(await update(children[1]!, { parentId: { before: parent, after: other } }));
    expect(await statusOf(parent)).toBe(done);
    expect(await statusOf(other)).toBe(active);

    // Closing it in the same write is the old parent's, not the new one's.
    const closing = await family(done, active);
    await ok(
      await update(closing.children[1]!, {
        parentId: { before: closing.parent, after: null },
        statusId: { before: active, after: done },
      }),
    );
    expect(await statusOf(closing.parent)).toBe(done);
    // Moving a finished one in or out completes nothing.
    const finished = await family(done, done);
    await ok(
      await update(finished.children[1]!, { parentId: { before: finished.parent, after: other } }),
    );
    expect(await statusOf(finished.parent)).toBe(active);
    expect(await statusOf(other)).toBe(active);
  });

  it('promotes a subtask to a task with the place it was given, in one entry', async () => {
    const { parent, children } = await family(active, active);
    const response = await ok(
      await update(children[0]!, {
        parentId: { before: parent, after: null },
        statusId: { before: active, after: backlog },
        position: { after: 'Zz', statusId: backlog, priority: 3, parentId: null },
      }),
    );
    expect(await response.json()).toMatchObject({ refused: [] });
    expect(await row(children[0]!)).toMatchObject({
      parent_id: null,
      status_id: backlog,
      position: 'Zz',
    });
    // Another subtask is still open under it.
    expect(await statusOf(parent)).toBe(active);
    const [entry] = await log(children[0]!);
    expect(entry?.changes).toEqual(
      expect.arrayContaining([
        { field: 'parentId', previous: parent, requested: null, applied: true },
      ]),
    );
  });

  it('nests a task under another and moves a subtask between parents', async () => {
    const parent = await task('Parent');
    const loose = await task('Loose');
    await ok(
      await update(loose, {
        parentId: { before: null, after: parent },
        position: { after: 'b0', statusId: active, priority: 3, parentId: parent },
      }),
    );
    expect(await row(loose)).toMatchObject({ parent_id: parent, position: 'b0' });
    const other = await task('Other');
    await ok(await update(loose, { parentId: { before: parent, after: other } }));
    expect((await row(loose)).parent_id).toBe(other);
    // A position computed for the old parent does not apply under the new one.
    await ok(
      await update(loose, {
        parentId: { before: other, after: parent },
        position: { after: 'c0', statusId: active, priority: 3, parentId: other },
      }),
    );
    expect(await row(loose)).toMatchObject({ parent_id: parent, position: 'b0' });
  });

  it('refuses a parent that would break the one-level rule or leave the project', async () => {
    const { parent, children } = await family(active);
    const loose = await task('Loose');
    const refusal = async (id: string, before: string | null, after: string) => {
      const response = await ok(await update(id, { parentId: { before, after } }));
      expect(await response.json()).toMatchObject({
        refused: [{ field: 'parentId', reason: 'invalid' }],
      });
      expect((await row(id)).parent_id).toBe(before);
    };
    // Under a subtask, a parent under anything, a task under itself.
    await refusal(loose, null, children[0]!);
    await refusal(parent, null, loose);
    await refusal(loose, null, loose);
    // Under a task of another project of the workspace.
    const elsewhere = uuidv7();
    const statusIds = STARTER_STATUSES.map(() => uuidv7());
    const statusId = statusIds[1]!;
    await ok(
      await request('projects', 'POST', {
        id: elsewhere,
        workspaceId,
        key: 'ELS',
        name: 'Elsewhere',
        color: 'orange',
        icon: null,
        position: 'a1',
        statuses: STARTER_STATUSES.map((starter, i) => ({
          ...starter,
          id: statusIds[i],
          position: 'a0',
          isDefault: true,
        })),
      }),
      201,
    );
    const foreign = uuidv7();
    await ok(
      await request('tasks', 'POST', {
        id: foreign,
        projectId: elsewhere,
        title: 'Foreign',
        statusId,
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId: null,
      }),
      201,
    );
    await sql`UPDATE projects SET key = ${`Y${retired}`} WHERE id = ${elsewhere}`;
    await refusal(loose, null, foreign);
  });

  it('leaves a refused move, a closed parent and a trashed parent alone', async () => {
    const stale = await family(active);
    const refused = await ok(
      await update(stale.children[0]!, { statusId: { before: backlog, after: done } }),
    );
    expect(await refused.json()).toMatchObject({ refused: [{ reason: 'stale' }] });
    expect(await statusOf(stale.parent)).toBe(active);

    const shipped = await status('Shipped', 'done');
    for (const closed of [cancelled, shipped]) {
      const { parent, children } = await family(active);
      await move(parent, closed);
      const before = await row(parent);
      await move(children[0]!, done);
      expect(await row(parent)).toEqual(before);
      expect(await log(parent)).toHaveLength(1);
    }

    const trashed = await family(active);
    await trash(trashed.parent);
    await move(trashed.children[0]!, done);
    expect(await statusOf(trashed.parent)).toBe(active);
    await trash(trashed.parent, false);
    expect(await statusOf(trashed.parent)).toBe(active);
  });

  it('never reopens a parent, and leaves one that was reopened open', async () => {
    const { parent, children } = await family(done, active);
    await move(children[1]!, done);
    expect(await statusOf(parent)).toBe(done);
    const added = await task('Later', { parentId: parent });
    expect(await statusOf(parent)).toBe(done);
    await move(children[1]!, active);
    expect(await statusOf(parent)).toBe(done);
    await move(added, done);
    await move(children[1]!, done);

    await move(parent, active);
    expect(await row(parent)).toMatchObject({ status_id: active, closed_at: null });
    // What is already finished is moved, trashed, restored and purged without closing it again.
    await move(children[0]!, cancelled);
    await move(children[0]!, done);
    await trash(added);
    await trash(added, false);
    await trash(added);
    await ok(await request(`tasks/${added}`, 'DELETE'));
    await task('Already done', { parentId: parent, statusId: done });
    expect(await statusOf(parent)).toBe(active);
    // New work finishing does.
    const more = await task('More', { parentId: parent });
    await move(more, done);
    expect(await statusOf(parent)).toBe(done);
  });

  it('takes the default done status, or the first when none is the default', async () => {
    const released = await status('Released', 'done', true, 'a2');
    const first = await status('Shipped', 'done', false, 'Zz');
    const byDefault = await family(active);
    await move(byDefault.children[0]!, done);
    expect(await statusOf(byDefault.parent)).toBe(released);

    await sql`UPDATE statuses SET is_default = false WHERE id = ${released}`;
    const fallback = await family(active);
    await move(fallback.children[0]!, done);
    expect(await statusOf(fallback.parent)).toBe(first);
  });

  it('completes the parent of an open subtask purged with its project in the trash', async () => {
    const { parent, children } = await family(done, active);
    await sql`UPDATE projects SET deleted_at = now() WHERE id = ${projectId}`;
    await ok(await request(`tasks/${children[1]!}`, 'DELETE'));
    expect(await statusOf(parent)).toBe(done);
    expect(await log(parent)).toMatchObject([{ user_id: owner.id }]);
  });

  // Each test's project connects a repository of its own, so the workspace makes a new
  // connection and shows its secret.
  let repositories = 0;
  async function connect(statusRules: Record<string, string>) {
    const managed = `integrations/github/projects/${projectId}`;
    const repository = `acme/app-${++repositories}`;
    const { secret, connection } = githubConnectionSecretResponseSchema.parse(
      await (await ok(await request(managed, 'POST', { repository }), 201)).json(),
    );
    await ok(await request(managed, 'PATCH', { statusRules }));
    let at = Date.UTC(2026, 0, 1);
    return (title: string, number: number, merged: boolean) => {
      at += 1000;
      const body = JSON.stringify({
        repository: { full_name: repository },
        action: merged ? 'closed' : 'opened',
        pull_request: {
          number,
          title,
          state: merged ? 'closed' : 'open',
          draft: false,
          merged,
          updated_at: new Date(at).toISOString(),
          head: { ref: `branch-${number}`, sha: 'a'.repeat(40) },
        },
      });
      return app.request(connection.webhookUrl, {
        method: 'POST',
        body,
        headers: {
          'Content-Type': 'application/json',
          'X-GitHub-Event': 'pull_request',
          'X-GitHub-Delivery': randomUUID(),
          'X-Hub-Signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
        },
      });
    };
  }

  it('completes the parent when a merged pull request finishes its last subtask', async () => {
    const { parent } = await family(active, done);
    const deliver = await connect({ prMerged: done });
    await ok(await deliver('feat: child (THR-2)', 1, false));
    expect(await statusOf(parent)).toBe(active);
    await receiver();
    await ok(await deliver('feat: child (THR-2)', 1, true));
    expect((await row(parent)).closed_at).not.toBeNull();
    expect(await log(parent)).toMatchObject([
      { user_id: null, via_token_name: 'GitHub', changes: [statusItem(active, done)] },
    ]);
    const sent = await deliveries();
    expect(sent.map(({ taskKey }) => taskKey).sort()).toEqual(['THR-1', 'THR-2']);
    expect(sent.find(({ taskKey }) => taskKey === 'THR-1')).toMatchObject({
      actor: { kind: 'token', viaTokenName: 'GitHub', integration: 'github' },
      changedFields: ['statusId'],
      statusTo: { id: done },
    });
  });

  it('completes the parent once for subtasks one delivery closes together', async () => {
    const { parent } = await family(active, active);
    const deliver = await connect({ prMerged: done });
    await ok(await deliver('feat: both (THR-2, THR-3)', 1, true));
    expect(await statusOf(parent)).toBe(done);
    expect(await log(parent)).toHaveLength(1);
  });

  it('leaves a parent the delivery names to its own rule, in one entry', async () => {
    const released = await status('Released', 'done');
    const { parent } = await family(active);
    const deliver = await connect({ prMerged: released });
    await ok(await deliver('feat: all (THR-1, THR-2)', 1, true));
    expect(await statusOf(parent)).toBe(released);
    const entries = await log(parent);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.changes).toMatchObject([
      { field: 'relations' },
      { field: 'statusId', requested: released },
    ]);
  });

  it('records a parent it links and completes once, after the subtask', async () => {
    const { parent, children } = await family(active);
    const deliver = await connect({ prMerged: done });
    // The parent's other pull request is open, so its own rule does not fire.
    await ok(await deliver('feat: parent (THR-1)', 1, false));
    const before = (await recorded()).length;
    await ok(await deliver('feat: all (THR-1, THR-2)', 2, true));
    expect(await statusOf(parent)).toBe(done);
    expect((await recorded()).slice(before)).toEqual([children[0], parent]);
    expect((await log(parent)).at(-1)!.changes).toMatchObject([
      { field: 'relations' },
      { field: 'statusId', requested: done },
    ]);
  });

  it('takes turns when siblings finish at once', async () => {
    for (let round = 0; round < 8; round++) {
      const { parent, children } = await family(active, active, active, active);
      const responses = await Promise.all(
        children.map((id) => update(id, { statusId: { before: active, after: done } })),
      );
      expect(responses.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
      expect(await statusOf(parent)).toBe(done);
      expect(await log(parent)).toHaveLength(1);
    }
  });

  it('takes turns with deliveries on the same family, whichever ids sort first', async () => {
    const deliver = await connect({ prMerged: done });
    let number = 0;
    for (let round = 0; round < 12; round++) {
      // Reparenting can leave a parent with a higher id than its subtasks.
      const ids = Array.from({ length: 4 }, () => uuidv7());
      if (round % 2) ids.reverse();
      const [parentId, ...childIds] = ids as [string, string, string, string];
      const parent = await task('Parent', { id: parentId });
      for (const id of childIds) await task('Child', { id, parentId: parent });
      const numbers = await sql`SELECT id, number FROM tasks WHERE parent_id = ${parent}`;
      const key = (id: string) => `THR-${numbers.find((n) => n.id === id)!.number}`;
      const [a, b, c] = childIds as [string, string, string];
      const finish = (id: string) => update(id, { statusId: { before: active, after: done } });
      const responses = await Promise.all([
        finish(a),
        deliver(`feat: ${key(a)} ${key(b)}`, ++number, true),
        finish(c),
        deliver(`feat: ${key(c)}`, ++number, true),
        update(parent, { title: { before: 'Parent', after: 'Renamed' } }),
      ]);
      for (const response of responses) await ok(response);
      expect(await statusOf(parent)).toBe(done);
      const moves = (await log(parent)).filter(({ changes }) =>
        (changes as { field: string }[]).some(({ field }) => field === 'statusId'),
      );
      expect(moves).toHaveLength(1);
    }
  });
});

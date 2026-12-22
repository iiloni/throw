import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  createMcpTokenResponseSchema,
  mentionLink,
  type StatusCategory,
  webhookPayloadSchema,
  webhookQueuedSchema,
  webhookResponseSchema,
  webhookSecretResponseSchema,
  webhooksResponseSchema,
} from '@throw/shared';
import { sql as query } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const origin = 'http://localhost:3000';
const signupResponse = z.object({ user: z.object({ id: z.string() }) });

type Account = { id: string; token: string };
const LANES = [
  ['Ideas', 'backlog'],
  ['Next', 'active'],
  ['Implementation', 'active'],
  ['Review', 'active'],
  ['Merging', 'active'],
  ['Done', 'done'],
  ['Cancelled', 'cancelled'],
] as const satisfies readonly (readonly [string, StatusCategory])[];
type Lane = (typeof LANES)[number][0];
type Board = { projectId: string; key: string; lanes: Record<Lane, string> };

const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const paragraph = (...content: unknown[]) => [{ type: 'paragraph', content }];

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)('webhook filters (THR-165)', { timeout: 30_000 }, () => {
  const database = `throw_hook_filters_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let workspaceId: string;
  let site: Board;
  let docs: Board;
  let boards = 0;
  let recordGithubChange: typeof import('../github/linkData').recordGithubChange;
  let transaction: typeof import('../db/client').db.transaction;

  function request(path: string, method = 'GET', payload?: unknown) {
    return app.request(`${origin}/api/${path}`, {
      method,
      headers: {
        Host: 'localhost:3000',
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: origin,
        Authorization: `Bearer ${owner.token}`,
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  async function ok(response: Response, status = 200) {
    expect(response.status, await response.clone().text()).toBe(status);
    return status === 204 ? null : (response.json() as Promise<unknown>);
  }
  async function signUp(name: string): Promise<Account> {
    const response = await app.request(`${origin}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { [API_PROTOCOL_HEADER]: '1', 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ name, email: `${randomUUID()}@example.com`, password: 'password1' }),
    });
    expect(response.status).toBe(200);
    return {
      ...signupResponse.parse(await response.json()).user,
      token: response.headers.get('set-auth-token')!,
    };
  }
  /** A project with the lanes of an orchestrated board. */
  async function board(name: string): Promise<Board> {
    const key = `F${String.fromCharCode(65 + boards++)}`;
    const projectId = uuidv7();
    const ids = LANES.map(() => uuidv7());
    const seen = new Set<string>();
    await ok(
      await request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key,
        name,
        color: 'teal',
        icon: null,
        position: `a${boards}`,
        statuses: LANES.map(([lane, category], i) => {
          const isDefault = !seen.has(category);
          seen.add(category);
          return { id: ids[i], name: lane, category, position: `a${i}`, isDefault };
        }),
      }),
      201,
    );
    return {
      projectId,
      key,
      lanes: Object.fromEntries(LANES.map(([lane], i) => [lane, ids[i]!])) as Record<Lane, string>,
    };
  }
  async function task(on: Board, lane: Lane, title = 'Ship it', parentId: string | null = null) {
    const id = uuidv7();
    await ok(
      await request('tasks', 'POST', {
        id,
        projectId: on.projectId,
        statusId: on.lanes[lane],
        title,
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId,
      }),
      201,
    );
    return id;
  }
  async function change(taskId: string, changes: Record<string, unknown>) {
    const [row] =
      await sql`SELECT title, status_id, priority, deleted_at FROM tasks WHERE id = ${taskId}`;
    const before: Record<string, unknown> = {
      title: row!.title,
      statusId: row!.status_id,
      priority: row!.priority,
      trashed: row!.deleted_at !== null,
    };
    await ok(
      await request(`tasks/${taskId}`, 'PATCH', {
        changeId: uuidv7(),
        changes: Object.fromEntries(
          Object.entries(changes).map(([field, after]) => [
            field,
            { before: before[field], after },
          ]),
        ),
      }),
    );
  }
  const move = (taskId: string, on: Board, lane: Lane) =>
    change(taskId, { statusId: on.lanes[lane] });
  const rename = (taskId: string, title: string) => change(taskId, { title });
  async function comment(taskId: string, body: unknown = paragraph(text('Looks good'))) {
    const id = uuidv7();
    await ok(await request('comments', 'POST', { id, taskId, body }), 201);
    return id;
  }
  async function createHook(fields: object, status = 201) {
    const body = await ok(
      await request('webhooks', 'POST', {
        workspaceId,
        name: 'Wake',
        url: 'https://example.com/hook',
        ignoreTokenWrites: false,
        ...fields,
      }),
      status,
    );
    return status === 201 ? webhookSecretResponseSchema.parse(body).webhook : body;
  }
  async function editHook(id: string, fields: object, status = 200) {
    const body = await ok(await request(`webhooks/${id}`, 'PATCH', fields), status);
    return status === 200 ? webhookResponseSchema.parse(body).webhook : body;
  }
  const deliveries = async (webhookId: string) =>
    (
      await sql<
        {
          event: string;
          status: string;
          payload: unknown;
          change_types: string[] | null;
          task_status_ids: string[] | null;
          due: number;
        }[]
      >`SELECT event, status, payload, change_types, task_status_ids,
        round(extract(epoch FROM next_attempt_at - clock_timestamp()))::int AS due
      FROM webhook_deliveries WHERE webhook_id = ${webhookId} ORDER BY id`
    ).map((row) => ({ ...row, payload: webhookPayloadSchema.parse(row.payload) }));
  const events = async (webhookId: string) =>
    (await deliveries(webhookId)).map(({ event, payload }) => [
      event,
      payload.statusTo?.name ?? null,
    ]);
  const fields = async (webhookId: string) =>
    (await deliveries(webhookId)).map(({ payload }) => payload.changedFields ?? null);
  /** Brings what a hook has waiting due in a few seconds, to see whether a change pushes it back. */
  const dueSoon = (webhookId: string) =>
    sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '5 seconds'
      WHERE webhook_id = ${webhookId} AND status = 'pending'`;
  /**
   * Runs `write` while another transaction holds the workspace's webhook lock, as a change to a
   * webhook does, and commits `change` before letting it go: the write reads its webhooks
   * before the change, and queues after it.
   */
  async function underLock(
    change: (tx: postgres.TransactionSql) => Promise<unknown>,
    write: () => Promise<unknown>,
  ) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks/${workspaceId.toLowerCase()}`}, 0))`;
      locked();
      await released;
      await change(tx);
    });
    await holding;
    const writing = write();
    // Long enough for the write to read its webhooks and wait on the lock.
    await new Promise((resolve) => setTimeout(resolve, 500));
    release();
    await held;
    await writing;
  }
  async function agent(name: string) {
    const made = createMcpTokenResponseSchema.parse(
      await ok(await request('mcp-tokens', 'POST', { workspaceId, name, agent: { name } }), 201),
    );
    return made.agents!.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))!.id;
  }
  /** A pull request linked to a task, changed by GitHub with an optional status rule move. */
  async function github(taskId: string, on: Board, moveTo?: Lane) {
    const [row] = await sql`SELECT number, status_id FROM tasks WHERE id = ${taskId}`;
    const link = {
      field: 'relations' as const,
      relationId: uuidv7(),
      previous: null,
      requested: 'open',
      previousName: null,
      requestedName: 'iiloni/throw#1 (open)',
      applied: true,
    };
    await transaction(async (tx) => {
      if (moveTo)
        await tx.execute(
          query`UPDATE tasks SET status_id = ${on.lanes[moveTo]} WHERE id = ${taskId}`,
        );
      await recordGithubChange(
        tx,
        {
          taskId,
          projectId: on.projectId,
          workspaceId,
          number: row!.number as number,
          key: on.key,
        },
        {
          link,
          ...(moveTo
            ? {
                move: {
                  item: {
                    field: 'statusId',
                    previous: row!.status_id as string,
                    requested: on.lanes[moveTo],
                    applied: true,
                  },
                  statusTo: { id: on.lanes[moveTo], name: moveTo, category: 'active' },
                },
              }
            : {}),
        },
      );
    });
  }

  beforeAll(async () => {
    control = postgres(testPostgres!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(testPostgres!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    const { env } = await import('../env');
    const client = await import('../db/client');
    sql = client.sql;
    transaction = client.db.transaction.bind(client.db);
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    ({ recordGithubChange } = await import('../github/linkData'));
    env.REGISTRATION = 'open';
    owner = await signUp('Owner');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id as string;
    site = await board('Site');
    docs = await board('Docs');
  }, 60_000);
  beforeEach(async () => {
    await sql`DELETE FROM webhooks`;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('lists each project’s statuses and keeps a filter to its project and target', async () => {
    const spare = await board('Spare');
    const inventory = webhooksResponseSchema.parse(await ok(await request('webhooks')));
    expect(inventory.filters).toBe(true);
    const listed = inventory.workspaces
      .find(({ id }) => id === workspaceId)
      ?.projects.find(({ id }) => id === spare.projectId);
    expect(listed?.statuses.map(({ name }) => name)).toEqual(LANES.map(([lane]) => lane));

    const hook = (await createHook({
      projectId: spare.projectId,
      changeTypes: ['created', 'moved', 'comments'],
      statusIds: [spare.lanes.Next, spare.lanes.Merging],
      ignoreIntegrationWrites: true,
    })) as { id: string };
    expect(hook).toMatchObject({
      changeTypes: ['created', 'moved', 'comments'],
      statusIds: [spare.lanes.Next, spare.lanes.Merging],
      ignoreIntegrationWrites: true,
    });

    // Statuses of another project, or with no project, are refused.
    await createHook({ projectId: spare.projectId, statusIds: [docs.lanes.Next] }, 400);
    await createHook({ statusIds: [spare.lanes.Next] }, 400);
    await editHook(hook.id, { statusIds: [docs.lanes.Next] }, 400);
    await editHook(hook.id, { projectId: null, statusIds: [spare.lanes.Next] }, 400);

    // A deleted status leaves the filter.
    await sql`DELETE FROM statuses WHERE id = ${spare.lanes.Merging}`;
    const after = webhooksResponseSchema
      .parse(await ok(await request('webhooks')))
      .webhooks.find(({ id }) => id === hook.id);
    expect(after?.statusIds).toEqual([spare.lanes.Next]);
    expect(await editHook(hook.id, { name: 'Renamed' })).toMatchObject({
      statusIds: [spare.lanes.Next],
    });

    // Moving to another project takes the status filter with the old one; the kinds stay.
    expect(await editHook(hook.id, { projectId: docs.projectId })).toMatchObject({
      statusIds: null,
      changeTypes: ['created', 'moved', 'comments'],
    });
  });

  it('keeps filters off an agent’s mentions alone', async () => {
    const made = createMcpTokenResponseSchema.parse(
      await ok(
        await request('mcp-tokens', 'POST', {
          workspaceId,
          name: 'Orchestrator',
          agent: { name: 'Orchestrator' },
        }),
        201,
      ),
    );
    const agentId = made.agents!.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))!.id;
    await createHook({ mentionAgentId: agentId, changeTypes: ['comments'] }, 400);
    const linked = (await createHook({
      mentionAgentId: agentId,
      projectId: site.projectId,
      agentTrigger: 'project_and_mentions',
      changeTypes: ['moved'],
      statusIds: [site.lanes.Next],
    })) as { id: string };
    await editHook(linked.id, { agentTrigger: 'mentions', changeTypes: ['moved'] }, 400);
    // An app from before filters switches it to mentions alone: the filters go with it.
    expect(await editHook(linked.id, { agentTrigger: 'mentions' })).toMatchObject({
      agentTrigger: 'mentions',
      changeTypes: null,
      statusIds: null,
    });
  });

  it('filters moves into or out of chosen statuses and sends other events in any status', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      statusIds: [site.lanes.Next],
    })) as { id: string };
    const id = await task(site, 'Implementation');
    await comment(id);
    await rename(id, 'Renamed in Implementation');
    await move(id, site, 'Review');
    await move(id, site, 'Next');
    await move(id, site, 'Implementation');
    await change(id, { trashed: true });
    await ok(await request(`tasks/${id}`, 'DELETE'));
    expect(await events(hook.id)).toEqual([
      ['task.created', 'Implementation'],
      ['comment.created', null],
      ['task.updated', null],
      ['task.updated', 'Next'],
      ['task.updated', 'Implementation'],
      ['task.updated', null],
      ['task.deleted', null],
    ]);
    const rows = await deliveries(hook.id);
    expect(rows[2]?.payload.changedFields).toEqual(['title']);
    expect(rows[3]?.task_status_ids).toEqual([site.lanes.Review, site.lanes.Next]);
    expect(rows[3]?.change_types).toEqual(['moved']);
    expect(rows.filter((row) => row.task_status_ids)).toHaveLength(2);
  });

  it('sends the edit or GitHub link beside an excluded move only to hooks that follow it', async () => {
    const id = await task(site, 'Implementation');
    const filter = { projectId: site.projectId, statusIds: [site.lanes.Next] };
    const all = (await createHook(filter)) as { id: string };
    const moves = (await createHook({ ...filter, changeTypes: ['moved'] })) as { id: string };
    const manual = (await createHook({ ...filter, ignoreIntegrationWrites: true })) as {
      id: string;
    };
    await change(id, { statusId: site.lanes.Review, title: 'Review me' });
    await github(id, site, 'Implementation');
    expect(await deliveries(moves.id)).toEqual([]);
    expect(await fields(manual.id)).toEqual([['title']]);
    expect(await fields(all.id)).toEqual([['title'], ['relations']]);
    const rows = await deliveries(all.id);
    expect(rows.map((row) => row.change_types)).toEqual([['edited'], ['github']]);
    for (const row of rows) {
      expect(row.payload).not.toHaveProperty('statusTo');
      expect(row.task_status_ids).toBeNull();
    }
  });

  it('sends only the kinds of change it follows', async () => {
    const hook = (await createHook({ projectId: site.projectId, changeTypes: ['moved'] })) as {
      id: string;
    };
    const id = await task(site, 'Next');
    await rename(id, 'Renamed');
    await comment(id);
    await change(id, { statusId: site.lanes.Implementation, priority: 1 });
    expect(await events(hook.id)).toEqual([['task.updated', 'Implementation']]);
    expect((await fields(hook.id))[0]).toContain('statusId');
    expect((await fields(hook.id))[0]).not.toContain('priority');
  });

  it('tells GitHub’s link apart from its rule’s move, and skips GitHub when told to', async () => {
    const moves = (await createHook({ projectId: site.projectId, changeTypes: ['moved'] })) as {
      id: string;
    };
    const everything = (await createHook({ projectId: site.projectId })) as { id: string };
    const quiet = (await createHook({
      projectId: site.projectId,
      ignoreIntegrationWrites: true,
    })) as { id: string };
    const id = await task(site, 'Implementation');
    const made = (await deliveries(everything.id)).length;

    await github(id, site);
    expect(await deliveries(moves.id)).toEqual([]);
    expect((await events(everything.id)).slice(made)).toEqual([['task.updated', null]]);
    expect((await fields(everything.id))[made]).toEqual(['relations']);

    await github(id, site, 'Review');
    expect(await events(moves.id)).toEqual([['task.updated', 'Review']]);
    expect(await fields(moves.id)).toEqual([['statusId']]);
    expect((await events(everything.id)).slice(made + 1)).toEqual([['task.updated', 'Review']]);
    expect((await fields(everything.id))[made + 1]).toEqual(['relations', 'statusId']);
    // Only the task's creation reached the webhook that skips GitHub.
    expect((await events(quiet.id)).map(([event]) => event)).toEqual(['task.created']);
  });

  it('lets filtered-out changes neither fold nor push back a quiet window', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      changeTypes: ['moved', 'comments'],
      statusIds: [site.lanes.Next],
      quietWindowSeconds: 60,
    })) as { id: string };
    const watched = await task(site, 'Implementation');
    const other = await task(site, 'Review');
    await move(watched, site, 'Next');
    await dueSoon(hook.id);

    // Another status, another kind or a typing heartbeat it does not follow: nothing moves.
    await move(other, site, 'Implementation');
    await rename(watched, 'Renamed in Next');
    await ok(await request(`tasks/${watched}/typing`, 'POST'), 204);
    const [waiting] = await deliveries(hook.id);
    expect(await deliveries(hook.id)).toHaveLength(1);
    expect(waiting).toMatchObject({ status: 'pending', payload: { changedFields: ['statusId'] } });
    expect(waiting!.due).toBeLessThanOrEqual(5);

    // A comment in Implementation still pushes the whole window back.
    await comment(other);
    expect((await deliveries(hook.id))[0]!.due).toBeGreaterThan(50);

    // Into Next and out again within the window: nothing to say.
    await move(watched, site, 'Review');
    expect((await deliveries(hook.id))[0]).toMatchObject({
      status: 'held',
      change_types: [],
      task_status_ids: null,
    });
  });

  it('omits only the net move through a chosen status from the delivery and quiet mode preview', async () => {
    const id = await task(site, 'Implementation');
    const hook = (await createHook({
      projectId: site.projectId,
      statusIds: [site.lanes.Next],
      quietWindowSeconds: 60,
    })) as { id: string };
    await move(id, site, 'Next');
    await move(id, site, 'Review');
    expect(await deliveries(hook.id)).toMatchObject([{ status: 'held' }]);

    await change(id, { statusId: site.lanes.Implementation, title: 'A new name' });
    const [row] = await deliveries(hook.id);
    expect(row).toMatchObject({
      status: 'pending',
      change_types: ['edited'],
      task_status_ids: null,
      payload: { changedFields: ['title'] },
    });
    expect(row?.payload).not.toHaveProperty('statusTo');
    const preview = webhookQueuedSchema.parse(
      await ok(await request(`webhooks/quiet-mode/queued?workspaceId=${workspaceId}`)),
    );
    expect(preview.webhooks[0]?.subjects).toMatchObject([
      { taskId: id, changeTypes: ['edited'], changes: [{ field: 'title' }] },
    ]);

    await move(id, site, 'Next');
    expect(await deliveries(hook.id)).toMatchObject([
      {
        status: 'pending',
        payload: {
          changedFields: expect.arrayContaining(['statusId', 'title']),
          statusTo: { name: 'Next' },
        },
      },
    ]);
  });

  it('pushes back a quiet window for typing only where the webhook follows edits', async () => {
    const edits = (await createHook({
      projectId: site.projectId,
      changeTypes: ['edited'],
      statusIds: [site.lanes.Next],
      quietWindowSeconds: 60,
    })) as { id: string };
    const inNext = await task(site, 'Next');
    const inReview = await task(site, 'Review');
    await rename(inNext, 'First');
    await dueSoon(edits.id);
    await ok(await request(`tasks/${inReview}/typing`, 'POST'), 204);
    expect((await deliveries(edits.id))[0]!.due).toBeGreaterThan(50);
  });

  it('announces a new task to a webhook of new tasks once it is named', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      changeTypes: ['created'],
      statusIds: [site.lanes.Next],
      quietWindowSeconds: 60,
    })) as { id: string };
    const id = await task(site, 'Implementation', 'New task');
    expect(await deliveries(hook.id)).toMatchObject([{ status: 'held', event: 'task.created' }]);
    await change(id, { title: 'Write the docs', statusId: site.lanes.Review });
    expect(await deliveries(hook.id)).toMatchObject([
      {
        status: 'pending',
        event: 'task.created',
        payload: { changedFields: expect.arrayContaining(['title']), statusTo: { name: 'Review' } },
      },
    ]);
    // Edits of a task it has already announced are not its to send.
    await sql`UPDATE webhook_deliveries SET attempts = 1, status = 'delivered' WHERE webhook_id = ${hook.id}`;
    await rename(id, 'Write the docs again');
    expect(await deliveries(hook.id)).toHaveLength(1);
  });

  it('drops what waits that narrowed filters no longer follow', async () => {
    const inNext = await task(site, 'Next');
    const inReview = await task(site, 'Review');
    const hook = (await createHook({
      projectId: site.projectId,
      quietWindowSeconds: 120,
    })) as { id: string };
    await comment(inNext);
    await comment(inReview);
    await github(inReview, site);
    await rename(inNext, 'Renamed');
    expect(await deliveries(hook.id)).toHaveLength(4);

    // Comments and GitHub's changes: the rename goes.
    await editHook(hook.id, { changeTypes: ['comments', 'github'] });
    expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
      'comment.created',
      'comment.created',
      'task.updated',
    ]);
    // A status filter leaves both comments and the GitHub link alone.
    await editHook(hook.id, { statusIds: [site.lanes.Next] });
    expect(await deliveries(hook.id)).toHaveLength(3);
    await editHook(hook.id, { ignoreIntegrationWrites: true, changeTypes: null, statusIds: null });
    expect(await events(hook.id)).toEqual([
      ['comment.created', null],
      ['comment.created', null],
    ]);
  });

  it('keeps a mixed delivery only while at least one kind passes both filters', async () => {
    const moved = await task(site, 'Implementation');
    const mixed = await task(site, 'Implementation');
    const chosen = await task(site, 'Next');
    const hook = (await createHook({ projectId: site.projectId, quietWindowSeconds: 60 })) as {
      id: string;
    };
    await move(moved, site, 'Review');
    await change(mixed, { title: 'Edited too', statusId: site.lanes.Review });
    await move(chosen, site, 'Review');
    const ids = async () => (await deliveries(hook.id)).map(({ payload }) => payload.taskId);
    await editHook(hook.id, { statusIds: [site.lanes.Next] });
    expect(await ids()).toEqual([mixed, chosen]);
    await editHook(hook.id, { changeTypes: ['moved'] });
    expect(await ids()).toEqual([chosen]);
  });

  it('narrows an orchestrator’s project changes, never its mentions', async () => {
    const made = createMcpTokenResponseSchema.parse(
      await ok(
        await request('mcp-tokens', 'POST', {
          workspaceId,
          name: 'Conductor',
          agent: { name: 'Conductor' },
        }),
        201,
      ),
    );
    const agentId = made.agents!.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))!.id;
    const hook = (await createHook({
      mentionAgentId: agentId,
      projectId: site.projectId,
      agentTrigger: 'project_and_mentions',
      changeTypes: ['moved'],
      statusIds: [site.lanes.Next],
      quietWindowSeconds: 60,
    })) as { id: string };
    const reviewing = await task(site, 'Review');
    const elsewhere = await task(docs, 'Review');
    const ask = paragraph(
      text('Can you look, '),
      mentionLink({ kind: 'agent', id: agentId, name: 'Conductor' }),
    );
    await move(reviewing, site, 'Merging');
    await comment(reviewing);
    expect(await deliveries(hook.id)).toEqual([]);

    // Mentions in a status and of a kind it leaves out, here or in another project, wake it.
    await comment(reviewing, ask);
    await comment(elsewhere, ask);
    await move(reviewing, site, 'Next');
    expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
      'comment.created',
      'comment.created',
      'task.updated',
    ]);
    // Narrowing further keeps them, as the mentions were never filtered.
    await editHook(hook.id, { statusIds: [site.lanes.Done] });
    expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
      'comment.created',
      'comment.created',
    ]);
  });

  it('completes a waiting creation whole, however its filters narrow the change', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      changeTypes: ['created', 'moved'],
      quietWindowSeconds: 60,
    })) as { id: string };
    const id = await task(site, 'Next', 'New task');
    // Named and moved at once, then moved back: the name still counts.
    await change(id, { title: 'Write the docs', statusId: site.lanes.Implementation });
    await move(id, site, 'Next');
    expect(await deliveries(hook.id)).toMatchObject([
      {
        status: 'pending',
        event: 'task.created',
        payload: { changedFields: expect.arrayContaining(['title']) },
      },
    ]);
  });

  it('drops a waiting creation when the task is purged, with its parent or alone', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      changeTypes: ['created'],
      quietWindowSeconds: 60,
    })) as { id: string };
    const parent = await task(site, 'Next', 'Parent');
    await task(site, 'Next', 'Subtask', parent);
    expect(await deliveries(hook.id)).toHaveLength(2);
    await change(parent, { trashed: true });
    await ok(await request(`tasks/${parent}`, 'DELETE'));
    expect(await deliveries(hook.id)).toEqual([]);
  });

  it('queues by the webhook’s window and filters as they are once the lock is held', async () => {
    const created = (await createHook({
      projectId: site.projectId,
      changeTypes: ['created'],
      quietWindowSeconds: 60,
    })) as { id: string };
    const narrowed = (await createHook({
      projectId: site.projectId,
      quietWindowSeconds: 60,
    })) as { id: string };
    const id = await task(site, 'Next', 'New task');
    await sql`DELETE FROM webhook_deliveries WHERE webhook_id = ${narrowed.id}`;
    // Its window ends as the task is named: the name is no creation it waits to complete.
    // The other webhook now follows comments alone.
    await underLock(
      (tx) =>
        tx`UPDATE webhooks SET quiet_window_seconds = CASE WHEN id = ${created.id} THEN 0 ELSE 60 END,
          change_types = CASE WHEN id = ${narrowed.id} THEN ARRAY['comments'] ELSE change_types END
          WHERE id IN (${created.id}, ${narrowed.id})`,
      () => rename(id, 'Write the docs'),
    );
    expect((await deliveries(created.id)).map(({ event }) => event)).toEqual(['task.created']);
    expect(await deliveries(narrowed.id)).toEqual([]);
  });

  it('keeps a folded delivery while any writer it holds still counts', async () => {
    const hook = (await createHook({ projectId: site.projectId, quietWindowSeconds: 120 })) as {
      id: string;
    };
    const id = await task(site, 'Implementation');
    await sql`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook.id}`;
    await rename(id, 'Renamed by hand');
    await github(id, site);
    const [folded] = await sql<{ sources: string[] }[]>`
      SELECT sources FROM webhook_deliveries WHERE webhook_id = ${hook.id}`;
    expect(folded?.sources).toEqual(['user', 'github']);
    await editHook(hook.id, { ignoreIntegrationWrites: true });
    expect(await fields(hook.id)).toEqual([['title', 'relations']]);
    // A delivery of GitHub's alone goes.
    const other = await task(site, 'Implementation');
    await sql`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook.id} AND payload ->> 'taskId' = ${other}`;
    await editHook(hook.id, { ignoreIntegrationWrites: false });
    await github(other, site);
    await editHook(hook.id, { ignoreIntegrationWrites: true });
    expect((await deliveries(hook.id)).map(({ payload }) => payload.taskId)).toEqual([id]);
  });

  it('narrows to an agent’s mentions by who a comment newly addresses', async () => {
    const agentId = await agent('Reviewer');
    const hook = (await createHook({ projectId: site.projectId, quietWindowSeconds: 60 })) as {
      id: string;
    };
    const id = await task(site, 'Review');
    await sql`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook.id}`;
    const ask = [
      text('Can you look, '),
      mentionLink({ kind: 'agent', id: agentId, name: 'Reviewer' }),
    ];
    const commentId = await comment(id, paragraph(...ask));
    await ok(
      await request(`comments/${commentId}`, 'PATCH', {
        body: paragraph(...ask, text(' when you can')),
      }),
    );
    expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
      'comment.created',
      'comment.updated',
    ]);
    // The edit kept the mention, so it is not one the agent is woken for.
    await editHook(hook.id, { mentionAgentId: agentId });
    expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual(['comment.created']);
  });

  it('works out a webhook’s change from its row as it is once locked', async () => {
    const hook = (await createHook({
      projectId: site.projectId,
      statusIds: [site.lanes.Next],
    })) as { id: string };
    // Another edit moves it to Docs and clears its statuses while this one renames it.
    await sql
      .begin(async (tx) => {
        await tx`SELECT FROM webhooks WHERE id = ${hook.id} FOR NO KEY UPDATE`;
        const renaming = editHook(hook.id, { name: 'Renamed' });
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx`UPDATE webhooks SET project_id = ${docs.projectId}, status_ids = NULL WHERE id = ${hook.id}`;
        return { renaming };
      })
      .then(({ renaming }) => renaming);
    const [row] =
      await sql`SELECT project_id, status_ids, name FROM webhooks WHERE id = ${hook.id}`;
    expect(row).toMatchObject({ project_id: docs.projectId, status_ids: null, name: 'Renamed' });
  });
});

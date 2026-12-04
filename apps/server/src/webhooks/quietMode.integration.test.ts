import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, webhookQuietModeSchema } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });

type Account = { id: string; token: string; workspaceId: string };

// Run inside the worktree stack. Each suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)('webhook quiet mode against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_quiet_mode_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let stranger: Account;
  let projectId: string;
  let projectKey: string;
  let modules: {
    db: typeof import('../db/client').db;
    enqueueWebhooks: typeof import('./enqueue').enqueueWebhooks;
    claim: typeof import('./worker').claim;
    nextDueInMs: typeof import('./worker').nextDueInMs;
  };

  const headers = (as: Account | null) => ({
    [API_PROTOCOL_HEADER]: '1',
    'Content-Type': 'application/json',
    Origin: 'http://localhost:3000',
    ...(as ? { Authorization: `Bearer ${as.token}` } : {}),
  });
  const read = (as: Account = owner, workspaceId = as.workspaceId) =>
    app.request(`http://localhost:3000/api/webhooks/quiet-mode?workspaceId=${workspaceId}`, {
      headers: headers(as),
    });
  const toggle = (quiet: boolean, as: Account | null = owner, workspaceId = owner.workspaceId) =>
    app.request('http://localhost:3000/api/webhooks/quiet-mode', {
      method: 'PUT',
      headers: headers(as),
      body: JSON.stringify({ workspaceId, quiet }),
    });
  async function account(name: string): Promise<Account> {
    const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
      method: 'POST',
      headers: headers(null),
      body: JSON.stringify({ name, email: `${randomUUID()}@example.com`, password: 'password123' }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const { id } = signupResponse.parse(await response.json()).user;
    const [member] = await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${id}`;
    return {
      id,
      token: response.headers.get('set-auth-token')!,
      workspaceId: member!.workspace_id,
    };
  }
  let projects = 0;
  async function project(workspaceId: string) {
    const key = `Q${String.fromCharCode(65 + (projects % 26), 65 + Math.floor(projects++ / 26))}`;
    const id = uuidv7();
    await sql`INSERT INTO projects (id, workspace_id, name, color, position, key)
      VALUES (${id}, ${workspaceId}, ${key}, 'teal', 'a0', ${key})`;
    return { id, key };
  }
  async function webhook(options: { account?: Account; seconds?: number; enabled?: boolean } = {}) {
    const id = uuidv7();
    const as = options.account ?? owner;
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, name, url, encrypted_secret, enabled, quiet_window_seconds)
      VALUES (${id}, ${as.id}, ${as.workspaceId}, 'Receiver', 'https://example.com', 'x',
        ${options.enabled ?? true}, ${options.seconds ?? 0})`;
    return id;
  }
  /** A delivery that is already due, unless it is held. */
  async function delivery(webhookId: string, status = 'pending', attempts = 0) {
    const id = uuidv7();
    await sql`INSERT INTO webhook_deliveries (id, webhook_id, event, payload, status, attempts, next_attempt_at, coalesce_key)
      VALUES (${id}, ${webhookId}, 'task.updated', '{}'::jsonb, ${status}, ${attempts},
        clock_timestamp() - interval '1 second', ${`task:${id}`})`;
    return id;
  }
  const deliveries = async (webhookId: string) =>
    sql`SELECT id, status, attempts, event, payload, coalesce_key,
        round(extract(epoch FROM next_attempt_at - clock_timestamp()))::int AS due
      FROM webhook_deliveries WHERE webhook_id = ${webhookId} ORDER BY id`;
  /** A task change as the shared write functions announce it, with the values it set. */
  function change(
    taskId: string,
    values: { field: 'title' | 'priority'; previous: unknown; requested: unknown }[],
    event: 'task.created' | 'task.updated' = 'task.updated',
  ) {
    return modules.db.transaction((tx) =>
      modules.enqueueWebhooks(
        tx,
        { userId: owner.id },
        {
          event,
          workspaceId: owner.workspaceId,
          projectId,
          projectKey,
          entityType: 'task',
          kind: event === 'task.created' ? 'created' : 'updated',
          taskId,
          taskNumber: 1,
          changedFields: values.map((value) => value.field),
          values: values.map((value) => ({ ...value, applied: true })),
        },
      ),
    );
  }
  async function claimed() {
    const rows = await modules.claim();
    return rows.map((row) => row.id).sort();
  }
  async function waitForBlockedRequest(pid: number) {
    await expect
      .poll(
        async () => {
          const [row] =
            await sql`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))) AS waiting`;
          return row!.waiting;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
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
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    const { enqueueWebhooks } = await import('./enqueue');
    const { claim, nextDueInMs } = await import('./worker');
    modules = { db: client.db, enqueueWebhooks, claim, nextDueInMs };
    env.REGISTRATION = 'open';
    owner = await account('Owner');
    stranger = await account('Stranger');
  }, 60_000);
  beforeEach(async () => {
    await sql`DELETE FROM webhooks`;
    await sql`DELETE FROM webhook_quiet_modes`;
    ({ id: projectId, key: projectKey } = await project(owner.workspaceId));
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it("reports the user's quiet mode and enabled webhooks in the workspace", async () => {
    await webhook();
    await webhook({ seconds: 60 });
    await webhook({ enabled: false });
    await webhook({ account: stranger });
    let state = webhookQuietModeSchema.parse(await (await read()).json());
    expect(state).toEqual({
      workspaceId: owner.workspaceId,
      quiet: false,
      since: null,
      enabledWebhooks: 2,
    });
    const response = await toggle(true);
    expect(response.status).toBe(200);
    state = webhookQuietModeSchema.parse(await response.json());
    expect(state.quiet).toBe(true);
    expect(state.since).not.toBeNull();
    expect(webhookQuietModeSchema.parse(await (await read()).json()).quiet).toBe(true);
    // Turning it on again keeps when it started.
    const again = webhookQuietModeSchema.parse(await (await toggle(true)).json());
    expect(again.since).toBe(state.since);
  });

  it('is private to members of the workspace', async () => {
    expect((await read(stranger, owner.workspaceId)).status).toBe(404);
    expect((await toggle(true, stranger, owner.workspaceId)).status).toBe(404);
    expect((await toggle(true, null)).status).toBe(401);
    const [row] = await sql`SELECT count(*)::int AS n FROM webhook_quiet_modes`;
    expect(row!.n).toBe(0);
  });

  it("holds everything the user's webhooks have waiting, retries included, and nothing else", async () => {
    const immediate = await webhook();
    const patient = await webhook({ seconds: 60 });
    const elsewhere = await webhook({ account: stranger });
    const held = [
      await delivery(immediate),
      await delivery(patient),
      await delivery(immediate, 'pending', 2),
    ];
    const other = await delivery(elsewhere);
    expect((await toggle(true)).status).toBe(200);
    expect(await claimed()).toEqual([other]);
    // The paused deliveries are overdue, but the worker sleeps until the claimed one's lease.
    expect(await modules.nextDueInMs()).toBeGreaterThan(60_000);
    const rows =
      await sql`SELECT status, attempts FROM webhook_deliveries WHERE id IN ${sql(held)}`;
    expect(rows.map((row) => row.attempts).sort()).toEqual([0, 0, 2]);
    expect(rows.every((row) => row.status === 'pending')).toBe(true);
  });

  it('folds changes to their net effect while on, even without a window', async () => {
    const hook = await webhook();
    await toggle(true);
    const named = uuidv7();
    await change(
      named,
      [{ field: 'title', previous: null, requested: 'New task' }],
      'task.created',
    );
    await change(named, [{ field: 'title', previous: 'New task', requested: 'Write the docs' }]);
    await change(named, [{ field: 'priority', previous: 3, requested: 1 }]);
    const undone = uuidv7();
    await change(undone, [{ field: 'priority', previous: 3, requested: 1 }]);
    await change(undone, [{ field: 'priority', previous: 1, requested: 3 }]);
    const blank = uuidv7();
    await change(
      blank,
      [{ field: 'title', previous: null, requested: 'New task' }],
      'task.created',
    );

    const rows = await deliveries(hook);
    expect(rows).toHaveLength(3);
    const byKey = new Map(rows.map((row) => [row.coalesce_key as string, row]));
    expect(byKey.get(`task:${named}`)).toMatchObject({ status: 'pending', event: 'task.created' });
    expect(byKey.get(`task:${named}`)!.payload.changedFields).toEqual(['title', 'priority']);
    expect(byKey.get(`task:${undone}`)).toMatchObject({ status: 'held' });
    expect(byKey.get(`task:${blank}`)).toMatchObject({ status: 'held' });
    expect(await claimed()).toEqual([]);

    // Ending quiet mode sends the real change and leaves the held ones held.
    expect((await toggle(false)).status).toBe(200);
    const sent = byKey.get(`task:${named}`)!.id as string;
    expect(await claimed()).toEqual([sent]);
    const after = await deliveries(hook);
    expect(after.filter((row) => row.status === 'held')).toHaveLength(2);
  });

  it('sends what waited at once when it ends, whatever the window, and keeps retries on schedule', async () => {
    const hook = await webhook({ seconds: 300 });
    await toggle(true);
    const id = uuidv7();
    await change(id, [{ field: 'priority', previous: 3, requested: 2 }]);
    const [waiting] = await deliveries(hook);
    expect(waiting).toMatchObject({ status: 'pending', due: 300 });
    const retry = await delivery(hook, 'pending', 1);
    await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '40 seconds' WHERE id = ${retry}`;
    await toggle(false);
    const rows = new Map((await deliveries(hook)).map((row) => [row.id as string, row]));
    expect(rows.get(waiting!.id as string)!.due).toBeLessThanOrEqual(0);
    // Its own schedule, give or take how long the toggle took.
    expect(rows.get(retry)!.due).toBeGreaterThan(30);
    expect(rows.get(retry)!.due).toBeLessThanOrEqual(40);
    expect(await claimed()).toEqual([waiting!.id]);
    // Turning it off when it is already off changes nothing.
    expect((await toggle(false)).status).toBe(200);
  });

  it("waits for the workspace's quiet-window lock", async () => {
    const hook = await webhook({ seconds: 60 });
    const waiting = await delivery(hook);
    await toggle(true);
    let pending: Promise<Response> | undefined;
    await sql.begin(async (tx) => {
      const [lock] = await tx`SELECT pg_backend_pid() AS pid,
        pg_advisory_xact_lock(hashtextextended(${`webhooks/${owner.workspaceId}`}, 0))`;
      pending = Promise.resolve(toggle(false));
      await waitForBlockedRequest(lock!.pid);
      // Still paused while the toggle waits behind a write that holds the lock.
      const [mode] = await tx`SELECT count(*)::int AS n FROM webhook_quiet_modes`;
      expect(mode!.n).toBe(1);
    });
    expect((await pending!).status).toBe(200);
    expect(await claimed()).toEqual([waiting]);
  });

  it('holds a change that raced quiet mode being turned on', async () => {
    const hook = await webhook();
    const id = uuidv7();
    let pending: Promise<void> | undefined;
    await sql.begin(async (tx) => {
      const [lock] = await tx`SELECT pg_backend_pid() AS pid,
        pg_advisory_xact_lock(hashtextextended(${`webhooks/${owner.workspaceId}`}, 0))`;
      // Turned on under the lock, as the toggle does; the write already read it as off.
      await tx`INSERT INTO webhook_quiet_modes (user_id, workspace_id) VALUES (${owner.id}, ${owner.workspaceId})`;
      pending = change(id, [{ field: 'priority', previous: 3, requested: 2 }]);
      // A write to a webhook with no window takes no lock unless quiet mode was on as it read.
      await pending;
    });
    await change(id, [{ field: 'priority', previous: 2, requested: 3 }]);
    // The first change was queued on its own, unfolded, before quiet mode was seen; the next
    // starts a fold of its own. The worker holds both.
    const rows = await deliveries(hook);
    expect(rows.map((row) => row.coalesce_key)).toEqual([null, `task:${id}`]);
    expect(await claimed()).toEqual([]);
  });
});

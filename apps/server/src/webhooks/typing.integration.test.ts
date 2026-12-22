import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER } from '@throw/shared';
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
describe.skipIf(!testPostgres)('typing heartbeat against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_typing_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let stranger: Account;
  let projectId: string;
  let otherProjectId: string;
  let statusId: string;

  const typing = (taskId: string, as: Account = owner) =>
    app.request(`http://localhost:3000/api/tasks/${taskId}/typing`, {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${as.token}`,
      },
    });
  async function account(name: string): Promise<Account> {
    const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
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
  async function project(workspaceId: string, name: string) {
    // Keys are unique in a workspace, and each test makes its own projects.
    const key = `${name}${String.fromCharCode(65 + (projects % 26), 65 + Math.floor(projects++ / 26))}`;
    const id = uuidv7();
    const status = uuidv7();
    await sql`INSERT INTO projects (id, workspace_id, name, color, position, key)
      VALUES (${id}, ${workspaceId}, ${key}, 'teal', 'a0', ${key})`;
    await sql`INSERT INTO statuses (id, workspace_id, project_id, name, category, position, is_default)
      VALUES (${status}, ${workspaceId}, ${id}, 'Doing', 'active', 'a0', true)`;
    return { id, status };
  }
  let number = 0;
  async function task(project = projectId, workspaceId = owner.workspaceId, status = statusId) {
    const id = uuidv7();
    await sql`INSERT INTO tasks (id, workspace_id, project_id, status_id, number, title, position, priority)
      VALUES (${id}, ${workspaceId}, ${project}, ${status}, ${++number}, 'Task', 'a0', 3)`;
    return id;
  }
  async function webhook(
    options: {
      account?: Account;
      projectId?: string | null;
      seconds?: number;
      enabled?: boolean;
    } = {},
  ) {
    const id = uuidv7();
    const as = options.account ?? owner;
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, enabled, quiet_window_seconds)
      VALUES (${id}, ${as.id}, ${as.workspaceId}, ${options.projectId ?? null}, 'Receiver',
        'https://example.com', 'x', ${options.enabled ?? true}, ${options.seconds ?? 60})`;
    return id;
  }
  /** A delivery due five seconds from now, as one queued near the end of its window. */
  async function delivery(webhookId: string, status = 'pending', attempts = 0) {
    const id = uuidv7();
    await sql`INSERT INTO webhook_deliveries (id, webhook_id, event, payload, status, attempts, next_attempt_at, coalesce_key)
      VALUES (${id}, ${webhookId}, 'task.updated', '{}'::jsonb, ${status}, ${attempts},
        clock_timestamp() + interval '5 seconds', ${`task:${id}`})`;
    return id;
  }
  /** Seconds from now until each delivery is due, rounded. */
  async function dueIn(...ids: string[]) {
    const rows =
      await sql`SELECT id, round(extract(epoch FROM next_attempt_at - clock_timestamp()))::int AS seconds
      FROM webhook_deliveries WHERE id IN ${sql(ids)}`;
    const byId = new Map(rows.map((row) => [row.id as string, row.seconds as number]));
    return ids.map((id) => byId.get(id));
  }
  const counts = async () =>
    (
      await sql`SELECT
        (SELECT count(*) FROM webhook_deliveries)::int AS deliveries,
        (SELECT count(*) FROM task_activity)::int AS activity,
        (SELECT count(*) FROM structure_activity)::int AS structure`
    )[0];
  async function waitForBlockedRequest(pid: number) {
    await expect
      // The request runs a few queries before it reaches the lock.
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
    env.REGISTRATION = 'open';
    owner = await account('Owner');
    stranger = await account('Stranger');
  }, 60_000);
  beforeEach(async () => {
    await sql`DELETE FROM webhooks`;
    ({ id: projectId, status: statusId } = await project(owner.workspaceId, 'THR'));
    ({ id: otherProjectId } = await project(owner.workspaceId, 'OTH'));
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it("pushes back what the task's quiet webhooks have waiting, and nothing else", async () => {
    const workspaceWide = await webhook();
    const scoped = await webhook({ projectId, seconds: 30 });
    const otherProject = await webhook({ projectId: otherProjectId });
    const immediate = await webhook({ seconds: 0 });
    const disabled = await webhook({ enabled: false });
    const elsewhere = await webhook({ account: stranger });
    const extended = [await delivery(workspaceWide), await delivery(scoped)];
    // A second waiting delivery of the same webhook, for another task, waits with it.
    extended.push(await delivery(workspaceWide));
    const untouched = [
      await delivery(otherProject),
      await delivery(immediate),
      await delivery(disabled),
      await delivery(elsewhere),
      await delivery(workspaceWide, 'held'),
      // A retry keeps its schedule.
      await delivery(workspaceWide, 'pending', 1),
    ];
    const before = await counts();
    expect((await typing(await task())).status).toBe(204);
    expect(await dueIn(...extended)).toEqual([60, 30, 60]);
    expect(await dueIn(...untouched)).toEqual([5, 5, 5, 5, 5, 5]);
    const [held] = await sql`SELECT status FROM webhook_deliveries WHERE id = ${untouched[4]!}`;
    expect(held!.status).toBe('held');
    expect(await counts()).toEqual(before);
  });

  it('follows a project webhook only while its project is out of the trash', async () => {
    const scoped = await webhook({ projectId });
    const waiting = await delivery(scoped);
    await sql`UPDATE projects SET deleted_at = now() WHERE id = ${projectId}`;
    expect((await typing(await task())).status).toBe(204);
    expect(await dueIn(waiting)).toEqual([5]);
  });

  it('is a no-op with nothing waiting: no delivery, log entry or task change', async () => {
    await webhook();
    await webhook({ projectId });
    const id = await task();
    const [before] = await sql`SELECT * FROM tasks WHERE id = ${id}`;
    const totals = await counts();
    expect((await typing(id)).status).toBe(204);
    expect(await counts()).toEqual(totals);
    expect((await sql`SELECT * FROM tasks WHERE id = ${id}`)[0]).toEqual(before);
  });

  it('never brings a delivery forward', async () => {
    const hook = await webhook({ seconds: 30 });
    const later = await delivery(hook);
    await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '50 seconds' WHERE id = ${later}`;
    expect((await typing(await task())).status).toBe(204);
    expect(await dueIn(later)).toEqual([50]);
  });

  it('answers 404 to someone outside the workspace and leaves its deliveries be', async () => {
    const waiting = await delivery(await webhook());
    const id = await task();
    expect((await typing(id, stranger)).status).toBe(404);
    expect((await typing(uuidv7())).status).toBe(404);
    expect(await dueIn(waiting)).toEqual([5]);
  });

  it('heeds a burst only once per few seconds for each task', async () => {
    const waiting = await delivery(await webhook());
    const id = await task();
    expect((await typing(id)).status).toBe(204);
    await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '5 seconds' WHERE id = ${waiting}`;
    expect((await typing(id)).status).toBe(204);
    expect(await dueIn(waiting)).toEqual([5]);
    // Another task is its own heartbeat.
    expect((await typing(await task())).status).toBe(204);
    expect(await dueIn(waiting)).toEqual([60]);
  });

  it("waits for the workspace's quiet-window lock and uses the window as it is then", async () => {
    const hook = await webhook({ seconds: 300 });
    const waiting = await delivery(hook);
    const id = await task();
    let pending: Promise<Response> | undefined;
    await sql.begin(async (tx) => {
      const [lock] = await tx`SELECT pg_backend_pid() AS pid,
        pg_advisory_xact_lock(hashtextextended(${`webhooks/${owner.workspaceId}`}, 0))`;
      // Shortened under the lock, as Settings does (`shortenWaiting`).
      await tx`UPDATE webhooks SET quiet_window_seconds = 20 WHERE id = ${hook}`;
      pending = Promise.resolve(typing(id));
      await waitForBlockedRequest(lock!.pid);
    });
    expect((await pending!).status).toBe(204);
    expect(await dueIn(waiting)).toEqual([20]);
  });

  it('does not queue behind the lock when nothing is waiting', async () => {
    await webhook();
    const id = await task();
    await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`webhooks/${owner.workspaceId}`}, 0))`;
      const response = await typing(id);
      expect(response.status).toBe(204);
    });
  });
});

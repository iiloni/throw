import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const base = process.env.THROW_TEST_POSTGRES;
type Account = { id: string; token: string };

describe.skipIf(!base)('comment read state against Postgres', () => {
  const database = `throw_comment_reads_${randomUUID().replaceAll('-', '')}`;
  const projectId = randomUUID();
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let member: Account;
  let workspaceId: string;

  function request(path: string, method = 'GET', body?: unknown, as = owner) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${as?.token ?? ''}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function mark(reads: { taskId: string; readAt: string }[], as = owner) {
    const response = await request('comment-reads', 'POST', { reads }, as);
    expect(response.status, await response.clone().text()).toBe(200);
    return z.object({ txid: z.number().nullable() }).parse(await response.json()).txid;
  }

  async function account(name: string) {
    const response = await request('auth/sign-up/email', 'POST', {
      email: `${randomUUID()}@example.com`,
      name,
      password: 'password123',
    });
    expect(response.status).toBe(200);
    return {
      id: z.object({ user: z.object({ id: z.string() }) }).parse(await response.json()).user.id,
      token: response.headers.get('set-auth-token')!,
    };
  }

  async function task() {
    const id = randomUUID();
    const response = await request('tasks', 'POST', {
      id,
      projectId,
      title: 'Read me',
      parentId: null,
      position: 'a0',
      description: null,
      descriptionVersion: null,
    });
    expect(response.status).toBe(201);
    return id;
  }

  async function readAt(taskId: string, userId = owner.id) {
    const [row] = await sql`
      SELECT read_at FROM task_comment_reads WHERE user_id = ${userId} AND task_id = ${taskId}`;
    return row ? new Date(row.read_at as string).toISOString() : undefined;
  }

  const join = () =>
    sql`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (${workspaceId}, ${member.id}, 'member')`;
  const leave = () =>
    sql`DELETE FROM workspace_members WHERE workspace_id = ${workspaceId} AND user_id = ${member.id}`;

  beforeAll(async () => {
    control = postgres(base!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(base!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    owner = await account('Owner');
    member = await account('Member');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    const response = await request('projects', 'POST', {
      id: projectId,
      workspaceId,
      key: 'CR',
      name: 'Reads',
      icon: null,
      color: 'teal',
      position: 'a0',
      statuses: STARTER_STATUSES.map((status) => ({
        ...status,
        id: randomUUID(),
        position: 'a0',
        isDefault: true,
      })),
    });
    expect(response.status).toBe(201);
  }, 60_000);
  afterEach(async () => {
    await sql`TRUNCATE task_comment_reads`;
    await sql`DELETE FROM workspace_members WHERE user_id = ${member.id} AND workspace_id = ${workspaceId}`;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('only moves a task’s read time forward, whatever order writes arrive in', async () => {
    const id = await task();
    const later = '2026-01-02T00:00:00.000Z';
    const earlier = '2026-01-01T00:00:00.000Z';
    expect(await mark([{ taskId: id, readAt: later }])).toEqual(expect.any(Number));
    // A replay, and a write queued earlier on another device, change nothing.
    expect(await mark([{ taskId: id, readAt: later }])).toBeNull();
    expect(await mark([{ taskId: id, readAt: earlier }])).toBeNull();
    expect(await readAt(id)).toBe(later);
    expect(await mark([{ taskId: id, readAt: '2026-01-03T00:00:00.000Z' }])).toEqual(
      expect.any(Number),
    );
    expect(await readAt(id)).toBe('2026-01-03T00:00:00.000Z');
  });

  it('takes a batch with repeated tasks at their latest, and cuts future times to now', async () => {
    const [first, second] = [await task(), await task()];
    const before = Date.now();
    await mark([
      { taskId: first, readAt: '2026-01-02T00:00:00.000Z' },
      { taskId: first, readAt: '2026-01-05T00:00:00.000Z' },
      { taskId: first, readAt: '2026-01-03T00:00:00.000Z' },
      { taskId: second, readAt: '2999-01-01T00:00:00.000Z' },
    ]);
    expect(await readAt(first)).toBe('2026-01-05T00:00:00.000Z');
    const clamped = Date.parse((await readAt(second))!);
    expect(clamped).toBeGreaterThanOrEqual(before - 5_000);
    expect(clamped).toBeLessThanOrEqual(Date.now() + 5_000);
  });

  it('uses the latest read time for UUIDs written in either case', async () => {
    const id = await task();
    await mark([
      { taskId: id, readAt: '2026-01-01T00:00:00.000Z' },
      { taskId: id.toUpperCase(), readAt: '2026-01-02T00:00:00.000Z' },
    ]);
    expect(await readAt(id)).toBe('2026-01-02T00:00:00.000Z');
  });

  it('chooses the latest timestamp within a millisecond', async () => {
    const id = await task();
    const latest = '2026-01-02T00:00:00.000002Z';
    await mark([
      { taskId: id, readAt: '2026-01-02T00:00:00.000001Z' },
      { taskId: id, readAt: latest },
    ]);
    const [row] = await sql`SELECT read_at = ${latest}::timestamptz AS latest
      FROM task_comment_reads WHERE user_id = ${owner.id} AND task_id = ${id}`;
    expect(row?.latest).toBe(true);
  });

  it('keeps each member’s reads apart and skips tasks the reader cannot reach', async () => {
    const id = await task();
    // Not a member yet: nothing is stored, and the write is not refused either.
    expect(await mark([{ taskId: id, readAt: '2026-01-01T00:00:00.000Z' }], member)).toBeNull();
    expect(await mark([{ taskId: randomUUID(), readAt: '2026-01-01T00:00:00.000Z' }])).toBeNull();
    await join();
    await mark([{ taskId: id, readAt: '2026-01-01T00:00:00.000Z' }]);
    await mark([{ taskId: id, readAt: '2026-02-01T00:00:00.000Z' }], member);
    expect(await readAt(id)).toBe('2026-01-01T00:00:00.000Z');
    expect(await readAt(id, member.id)).toBe('2026-02-01T00:00:00.000Z');
    const [stored] = await sql`
      SELECT workspace_id FROM task_comment_reads WHERE user_id = ${member.id} AND task_id = ${id}`;
    expect(stored!.workspace_id).toBe(workspaceId);
  });

  it('removes a member’s reads when they leave, and every reader’s when the task is purged', async () => {
    const [kept, purged] = [await task(), await task()];
    await join();
    for (const as of [owner, member])
      await mark(
        [
          { taskId: kept, readAt: '2026-01-01T00:00:00.000Z' },
          { taskId: purged, readAt: '2026-01-01T00:00:00.000Z' },
        ],
        as,
      );
    await leave();
    expect(await readAt(kept, member.id)).toBeUndefined();
    expect(await readAt(kept)).toBeDefined();
    await sql`DELETE FROM tasks WHERE id = ${purged}`;
    expect(await readAt(purged)).toBeUndefined();
    expect(await readAt(kept)).toBeDefined();
  });

  it('writes no history, change feed or webhook deliveries', async () => {
    const id = await task();
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${randomUUID()}, ${owner.id}, ${workspaceId}, ${projectId}, 'Receiver', 'https://example.com', 'x', false)`;
    const counts = async () =>
      (
        await sql`SELECT
          (SELECT count(*) FROM webhook_deliveries)::int AS deliveries,
          (SELECT count(*) FROM comment_activity)::int AS comments,
          (SELECT count(*) FROM task_activity)::int AS tasks`
      )[0];
    const before = await counts();
    await mark([{ taskId: id, readAt: '2026-01-01T00:00:00.000Z' }]);
    expect(await counts()).toEqual(before);
    await sql`DELETE FROM webhooks WHERE project_id = ${projectId}`;
  });

  it('refuses malformed and oversized batches', async () => {
    const id = await task();
    for (const body of [
      { reads: [] },
      { reads: [{ taskId: id, readAt: 'yesterday' }] },
      { reads: [{ taskId: id, readAt: '2026-01-01T00:00:00.000Z', userId: member.id }] },
      {
        reads: Array.from({ length: 2001 }, () => ({
          taskId: id,
          readAt: '2026-01-01T00:00:00.000Z',
        })),
      },
    ])
      expect((await request('comment-reads', 'POST', body)).status).toBe(400);
  });
});

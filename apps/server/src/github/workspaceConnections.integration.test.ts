import { createHmac, randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  githubConnectionResponseSchema,
  githubConnectResponseSchema,
  githubItemsResponseSchema,
  githubRepositoryConnectionSecretResponseSchema,
  githubRepositoryConnectionsResponseSchema,
  mcpTools,
  STARTER_STATUSES,
} from '@throw/shared';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const sha = (n: number) => n.toString(16).padStart(40, '0');

/** The migrations up to and including `last`, so a test can fill an older schema. */
async function migrationsUpTo(last: number) {
  const dir = await mkdtemp(join(tmpdir(), 'throw-migrations-'));
  await cp(migrationsFolder, dir, { recursive: true });
  const journalPath = join(dir, 'meta', '_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as {
    entries: { idx: number }[];
  };
  journal.entries = journal.entries.filter((entry) => entry.idx <= last);
  await writeFile(journalPath, JSON.stringify(journal));
  return dir;
}

function databaseUrl(name: string) {
  const url = new URL(testPostgres!);
  url.pathname = name;
  return url.href;
}

// Run inside the worktree stack. Each suite migrates and drops its own database.
describe.skipIf(!testPostgres)('migration 0033 on populated data', { timeout: 60_000 }, () => {
  const database = `throw_gh_migration_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let older: string;

  beforeAll(async () => {
    control = postgres(testPostgres!, { onnotice: () => {} });
    await control`CREATE DATABASE ${control(database)}`;
    sql = postgres(databaseUrl(database), { max: 1, onnotice: () => {} });
    older = await migrationsUpTo(32);
    await migrate(drizzle(sql), { migrationsFolder: older });
  });
  afterAll(async () => {
    await sql?.end();
    if (older) await rm(older, { recursive: true, force: true });
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
  });

  it('shares one connection per workspace repository and keeps every project’s setup', async () => {
    const ids = Object.fromEntries(
      [
        'w',
        'w2',
        'w3',
        'p1',
        'p2',
        'p3',
        'p4',
        'p5',
        'p6',
        's1',
        's3',
        'c1',
        'c2',
        'c3',
        'c4',
        'c5',
        'c6',
      ].map((key) => [key, uuidv7()]),
    ) as Record<string, string>;
    const token = () => randomUUID().replaceAll('-', '');
    await sql`INSERT INTO workspaces (id, name, position) VALUES
      (${ids.w!}, 'Shared', 'a0'), (${ids.w2!}, 'Other', 'a1'), (${ids.w3!}, 'Donor', 'a2')`;
    const projects: [string, string, string][] = [
      ['p1', 'w', 'ONE'],
      ['p2', 'w', 'TWO'],
      ['p3', 'w', 'TRI'],
      ['p4', 'w2', 'ONE'],
      ['p5', 'w3', 'ONE'],
      ['p6', 'w3', 'TWO'],
    ];
    for (const [project, workspace, key] of projects)
      await sql`INSERT INTO projects (id, workspace_id, name, key, color, position)
        VALUES (${ids[project]!}, ${ids[workspace]!}, ${key}, ${key}, 'teal', 'a0')`;
    for (const [status, project] of [
      ['s1', 'p1'],
      ['s3', 'p3'],
    ] as const)
      await sql`INSERT INTO statuses (id, workspace_id, project_id, name, category, position, is_default)
        VALUES (${ids[status]!}, ${ids.w!}, ${ids[project]!}, 'Done', 'done', 'a0', true)`;
    const connection = (
      id: string,
      workspace: string,
      project: string,
      repository: string,
      fields: {
        enabled?: boolean;
        token?: string | null;
        lastDelivery?: string | null;
        createdAt: string;
        merged?: string | null;
      },
    ) => sql`INSERT INTO github_connections
      (id, workspace_id, project_id, repository, auth_mode, enabled, webhook_token,
       encrypted_webhook_secret, encrypted_token, last_delivery_at, last_delivery_status,
       pr_merged_status_id, created_at)
      VALUES (${ids[id]!}, ${ids[workspace]!}, ${ids[project]!}, ${repository},
        ${fields.token ? 'token' : 'webhook'}, ${fields.enabled ?? true}, ${token()},
        ${`v1.secret-${id}`}, ${fields.token ?? null}, ${fields.lastDelivery ?? null},
        ${fields.lastDelivery ? 'ok' : null}, ${fields.merged ?? null}, ${fields.createdAt})`;
    // Two projects of one workspace connected one repository, in different case. The one that
    // holds a token is kept; the other's URL retires.
    await connection('c1', 'w', 'p1', 'Acme/App', {
      createdAt: '2026-01-01T00:00:00Z',
      lastDelivery: '2026-03-01T00:00:00Z',
      merged: ids.s1,
    });
    await connection('c2', 'w', 'p2', 'acme/app', {
      createdAt: '2026-02-01T00:00:00Z',
      token: 'v1.token-c2',
    });
    await connection('c3', 'w', 'p3', 'acme/other', {
      createdAt: '2026-01-01T00:00:00Z',
      merged: ids.s3,
    });
    // Another workspace's connection to the same repository is its own.
    await connection('c4', 'w2', 'p4', 'acme/app', { createdAt: '2026-01-01T00:00:00Z' });
    // The connection that is on is kept, and takes the token of the one that is off.
    await connection('c5', 'w3', 'p5', 'acme/app', { createdAt: '2026-01-01T00:00:00Z' });
    await connection('c6', 'w3', 'p6', 'acme/app', {
      createdAt: '2026-02-01T00:00:00Z',
      enabled: false,
      token: 'v1.token-c6',
    });
    const receipt = (id: string, delivery: string, signal: object | null = null) =>
      sql`INSERT INTO github_deliveries (connection_id, delivery_id, event, signal_key, signal, received_at)
        VALUES (${ids[id]!}, ${delivery}, 'pull_request_review',
          ${signal ? '["acme/app","pr",1]' : null}, ${signal ? JSON.stringify(signal) : null}::jsonb,
          '2026-03-01T00:00:00Z')`;
    await receipt('c1', 'd-1', { event: 'pull_request_review' });
    await receipt('c2', 'd-2');
    await receipt('c1', 'd-same');
    await receipt('c2', 'd-same');

    await migrate(drizzle(sql), { migrationsFolder });

    const connections = await sql`
      SELECT id, workspace_id, repository, auth_mode, enabled, encrypted_token, webhook_token
      FROM github_connections ORDER BY id`;
    expect(connections.map((row) => row.id).sort()).toEqual(
      [ids.c2, ids.c3, ids.c4, ids.c5].sort(),
    );
    const byId = new Map(connections.map((row) => [row.id as string, row]));
    expect(byId.get(ids.c2!)).toMatchObject({ repository: 'acme/app', auth_mode: 'token' });
    expect(byId.get(ids.c5!)).toMatchObject({
      enabled: true,
      auth_mode: 'token',
      encrypted_token: 'v1.token-c6',
    });
    const bindings = await sql`SELECT project_id, connection_id, workspace_id
      FROM project_github_connections ORDER BY project_id`;
    expect(bindings.map((row) => [row.project_id, row.connection_id]).sort()).toEqual(
      [
        [ids.p1, ids.c2],
        [ids.p2, ids.c2],
        [ids.p3, ids.c3],
        [ids.p4, ids.c4],
        [ids.p5, ids.c5],
        [ids.p6, ids.c5],
      ].sort(),
    );
    const settings = await sql`SELECT project_id, pr_merged_status_id
      FROM project_github_settings ORDER BY project_id`;
    expect(settings.map((row) => [row.project_id, row.pr_merged_status_id]).sort()).toEqual(
      [
        [ids.p1, ids.s1],
        [ids.p3, ids.s3],
      ].sort(),
    );
    const receipts = await sql`SELECT connection_id, delivery_id, signal
      FROM github_deliveries ORDER BY delivery_id`;
    expect(receipts.map((row) => [row.connection_id, row.delivery_id])).toEqual([
      [ids.c2, 'd-1'],
      [ids.c2, 'd-2'],
      [ids.c2, 'd-same'],
    ]);
    expect(receipts[0]!.signal).toEqual({ event: 'pull_request_review' });

    // One connection per workspace and repository from now on, whatever the case.
    await expect(
      sql`INSERT INTO github_connections (id, workspace_id, repository, webhook_token, encrypted_webhook_secret)
        VALUES (${uuidv7()}, ${ids.w!}, 'ACME/APP', ${token()}, 'v1.x')`,
    ).rejects.toThrow(/github_connections_repository/);
    // A project binds only its own workspace's connections.
    await expect(
      sql`INSERT INTO project_github_connections (project_id, connection_id, workspace_id)
        VALUES (${ids.p4!}, ${ids.c3!}, ${ids.w!})`,
    ).rejects.toThrow(/project_github_connections_project_fk/);
    await expect(
      sql`INSERT INTO project_github_connections (project_id, connection_id, workspace_id)
        VALUES (${ids.p4!}, ${ids.c3!}, ${ids.w2!})`,
    ).rejects.toThrow(/project_github_connections_connection_fk/);
    // Purging a project unbinds it; deleting a status turns off the rules naming it.
    await sql`DELETE FROM statuses WHERE id = ${ids.s3!}`;
    expect(
      (
        await sql`SELECT pr_merged_status_id FROM project_github_settings WHERE project_id = ${ids.p3!}`
      )[0],
    ).toEqual({ pr_merged_status_id: null });
    await sql`DELETE FROM projects WHERE id = ${ids.p1!}`;
    expect(
      await sql`SELECT project_id FROM project_github_connections WHERE connection_id = ${ids.c2!}`,
    ).toEqual([{ project_id: ids.p2 }]);
    expect(
      await sql`SELECT project_id FROM project_github_settings WHERE project_id = ${ids.p1!}`,
    ).toEqual([]);
  });
});

describe.skipIf(!testPostgres)('workspace GitHub connections', { timeout: 30_000 }, () => {
  const database = `throw_gh_workspace_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let stranger: { id: string; token: string };
  let workspaceId: string;

  function request(path: string, method = 'GET', body?: unknown, token = owner.token) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${token}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function account(name: string) {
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
    return {
      ...signupResponse.parse(await response.json()).user,
      token: response.headers.get('set-auth-token')!,
    };
  }
  async function ok(response: Response, status = 200) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response;
  }
  async function project(key: string) {
    const id = uuidv7();
    const statuses = [
      ...STARTER_STATUSES.map((status) => ({ ...status, isDefault: true })),
      { name: 'Review', category: 'active' as const, isDefault: false },
    ].map((status) => ({ ...status, id: uuidv7(), position: 'a0' }));
    await ok(
      await request('projects', 'POST', {
        id,
        workspaceId,
        key,
        name: key,
        color: 'teal',
        icon: null,
        position: 'a0',
        statuses,
      }),
      201,
    );
    const status = (name: string) => statuses.find((s) => s.name === name)!.id;
    return {
      id,
      key,
      progress: status('In progress'),
      review: status('Review'),
      done: status('Done'),
    };
  }
  async function task(projectId: string, title: string) {
    const id = uuidv7();
    await ok(
      await request('tasks', 'POST', {
        id,
        projectId,
        title,
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId: null,
      }),
      201,
    );
    return id;
  }
  const workspaceConnections = () => `integrations/github/workspaces/${workspaceId}/connections`;
  async function connectWorkspace(repository: string, projectIds: string[], extra: object = {}) {
    return githubRepositoryConnectionSecretResponseSchema.parse(
      await (
        await ok(
          await request(workspaceConnections(), 'POST', { repository, projectIds, ...extra }),
          201,
        )
      ).json(),
    );
  }
  function deliver(
    made: { secret: string; connection: { webhookUrl: string } },
    event: string,
    payload: Record<string, unknown>,
    delivery: string = randomUUID(),
  ) {
    const body = JSON.stringify(payload);
    return app.request(`http://localhost:3000${new URL(made.connection.webhookUrl).pathname}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': event,
        'X-GitHub-Delivery': delivery,
        'X-Hub-Signature-256': `sha256=${createHmac('sha256', made.secret).update(body).digest('hex')}`,
      },
      body,
    });
  }
  let clock = Date.UTC(2026, 5, 1);
  function pullRequest(
    repository: string,
    number: number,
    title: string,
    {
      action = 'opened',
      merged = false,
      draft = false,
      updatedAt,
    }: { action?: string; merged?: boolean; draft?: boolean; updatedAt?: number } = {},
  ) {
    clock += 60_000;
    const at = new Date(updatedAt ?? clock).toISOString();
    return {
      action,
      repository: { full_name: repository },
      pull_request: {
        number,
        title,
        state: action === 'closed' ? 'closed' : 'open',
        draft,
        merged,
        merged_at: merged ? at : null,
        merge_commit_sha: merged ? sha(number) : null,
        updated_at: at,
        head: { ref: `branch-${number}`, sha: sha(1000 + number) },
      },
    };
  }
  const statusOf = async (taskId: string) =>
    (await sql`SELECT status_id FROM tasks WHERE id = ${taskId}`)[0]!.status_id as string;
  const linksOf = (taskId: string) =>
    sql`SELECT repo, number, state, review_decision FROM task_github_links
      WHERE task_id = ${taskId} ORDER BY repo, number`;
  const view = async (projectId: string) =>
    githubConnectionResponseSchema.parse(
      await (await ok(await request(`integrations/github/projects/${projectId}`))).json(),
    );

  beforeAll(async () => {
    control = postgres(testPostgres!, { onnotice: () => {} });
    await control`CREATE DATABASE ${control(database)}`;
    vi.stubEnv('DATABASE_URL', databaseUrl(database));
    const { env } = await import('../env');
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    env.REGISTRATION = 'open';
    owner = await account('Owner');
    stranger = await account('Stranger');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('manages one connection per repository for members only', async () => {
    const alpha = await project('MGA');
    const made = await connectWorkspace('Acme/Managed', [alpha.id]);
    expect(made.secret).toMatch(/^throw_ghsec_/);
    expect(made.connection).toMatchObject({
      repository: 'Acme/Managed',
      projectIds: [alpha.id],
      hasToken: false,
    });
    const duplicate = await request(workspaceConnections(), 'POST', {
      repository: 'ACME/managed',
    });
    expect(duplicate.status).toBe(409);
    const path = `${workspaceConnections()}/${made.connection.id}`;
    for (const [method, target] of [
      ['GET', workspaceConnections()],
      ['GET', path],
      ['PATCH', path],
      ['DELETE', path],
      ['POST', `${path}/secret`],
      ['POST', `${path}/url`],
      ['PUT', `integrations/github/projects/${alpha.id}/connections/${made.connection.id}`],
    ] as const)
      expect(
        (
          await request(
            target,
            method,
            method === 'PATCH' ? { enabled: false } : undefined,
            stranger.token,
          )
        ).status,
        `${method} ${target}`,
      ).toBe(404);
    // A project of another workspace cannot be bound.
    const strangerWorkspace = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${stranger.id}`
    )[0]!.workspace_id as string;
    expect(
      (
        await request(
          `integrations/github/workspaces/${strangerWorkspace}/connections`,
          'POST',
          { repository: 'acme/theirs', projectIds: [alpha.id] },
          stranger.token,
        )
      ).status,
    ).toBe(400);

    const patched = await ok(
      await request(path, 'PATCH', { token: 'a-token-of-twenty-characters' }),
    );
    expect(await patched.json()).toMatchObject({
      connection: { authMode: 'token', hasToken: true },
    });
    const rotated = githubRepositoryConnectionSecretResponseSchema.parse(
      await (await ok(await request(`${path}/secret`, 'POST'))).json(),
    );
    expect(rotated.secret).not.toBe(made.secret);
    expect(
      (await deliver(made, 'ping', { repository: { full_name: 'acme/managed' } })).status,
    ).toBe(401);
    expect(
      (await deliver(rotated, 'ping', { repository: { full_name: 'acme/managed' } })).status,
    ).toBe(200);
    const listed = githubRepositoryConnectionsResponseSchema.parse(
      await (await ok(await request(workspaceConnections()))).json(),
    );
    expect(listed.connections.find((c) => c.id === made.connection.id)).toMatchObject({
      lastDelivery: { event: 'ping', status: 'ok' },
    });
    expect(JSON.stringify(listed)).not.toContain(rotated.secret);

    await ok(await request(path, 'DELETE'), 204);
    expect(
      (await deliver(rotated, 'ping', { repository: { full_name: 'acme/managed' } })).status,
    ).toBe(404);
    expect((await view(alpha.id)).connections).toEqual([]);
  });

  it('fans one delivery out to every project that follows the repository', async () => {
    const alpha = await project('ALP');
    const beta = await project('BET');
    const inAlpha = await task(alpha.id, 'Alpha work');
    const inBeta = await task(beta.id, 'Beta work');
    const made = await connectWorkspace('Acme/Shared', [beta.id, alpha.id]);
    expect(made.connection.projectIds).toEqual([alpha.id, beta.id].sort());

    const delivery = randomUUID();
    const opened = pullRequest('acme/shared', 1, 'ALP-1 and BET-1 together');
    expect(await (await deliver(made, 'pull_request', opened, delivery)).json()).toEqual({
      ok: true,
      status: 'ok',
    });
    expect(await linksOf(inAlpha)).toEqual([
      { repo: 'acme/shared', number: 1, state: 'open', review_decision: null },
    ]);
    expect(await linksOf(inBeta)).toEqual([
      { repo: 'acme/shared', number: 1, state: 'open', review_decision: null },
    ]);
    expect(await (await deliver(made, 'pull_request', opened, delivery)).json()).toEqual({
      ok: true,
      duplicate: true,
    });

    // A review is stored once, on the connection's receipt, and reaches both links.
    const review = randomUUID();
    await ok(
      await deliver(
        made,
        'pull_request_review',
        {
          action: 'submitted',
          repository: { full_name: 'acme/shared' },
          pull_request: { number: 1 },
          review: { id: 7, user: { id: 70 }, state: 'approved' },
        },
        review,
      ),
    );
    expect(
      await sql`SELECT connection_id, signal_key FROM github_deliveries WHERE delivery_id = ${review}`,
    ).toEqual([{ connection_id: made.connection.id, signal_key: '["acme/shared","pr",1]' }]);
    expect((await linksOf(inAlpha))[0]!.review_decision).toBe('approved');
    expect((await linksOf(inBeta))[0]!.review_decision).toBe('approved');

    // With no active project following it, a delivery is recorded and left unclaimed.
    await sql`UPDATE projects SET deleted_at = now() WHERE id IN (${alpha.id}, ${beta.id})`;
    const quiet = randomUUID();
    const ignored = await deliver(
      made,
      'ping',
      { repository: { full_name: 'acme/shared' } },
      quiet,
    );
    expect(ignored.status).toBe(202);
    expect(await ignored.json()).toMatchObject({
      reason: 'Every project that follows this repository is in the trash.',
    });
    expect(await sql`SELECT 1 FROM github_deliveries WHERE delivery_id = ${quiet}`).toEqual([]);
    // One project back: the redelivery is handled, for it alone.
    await sql`UPDATE projects SET deleted_at = NULL WHERE id = ${beta.id}`;
    const closed = pullRequest('acme/shared', 1, 'ALP-1 and BET-1 together', { action: 'closed' });
    await ok(await deliver(made, 'pull_request', closed));
    expect((await linksOf(inBeta))[0]!.state).toBe('closed');
    expect((await linksOf(inAlpha))[0]!.state).toBe('open');

    // Purging a project unbinds it and keeps the workspace's connection.
    await sql`DELETE FROM projects WHERE id = ${alpha.id}`;
    const left = githubRepositoryConnectionsResponseSchema.parse(
      await (await ok(await request(workspaceConnections()))).json(),
    );
    expect(left.connections.find((c) => c.id === made.connection.id)?.projectIds).toEqual([
      beta.id,
    ]);
    await ok(
      await request(
        `integrations/github/projects/${beta.id}/connections/${made.connection.id}`,
        'DELETE',
      ),
    );
    const none = await deliver(made, 'ping', { repository: { full_name: 'acme/shared' } });
    expect(await none.json()).toMatchObject({ reason: 'No project follows this repository.' });
  });

  it('moves a project’s tasks by its shared rules, whichever repository reports', async () => {
    const gamma = await project('GAM');
    const work = await task(gamma.id, 'Ship it');
    const web = await connectWorkspace('acme/web', [gamma.id]);
    const api = await connectWorkspace('acme/api', []);
    expect(
      (
        await request(
          `integrations/github/projects/${gamma.id}/connections/${api.connection.id}`,
          'PUT',
        )
      ).status,
    ).toBe(201);
    await ok(
      await request(
        `integrations/github/projects/${gamma.id}/connections/${api.connection.id}`,
        'PUT',
      ),
    );
    const rules = await ok(
      await request(`integrations/github/projects/${gamma.id}/status-rules`, 'PATCH', {
        prReadyForReview: gamma.progress,
        prMerged: gamma.done,
      }),
    );
    expect(await rules.json()).toEqual({
      statusRules: {
        prDraftOpened: null,
        prReadyForReview: gamma.progress,
        prMerged: gamma.done,
        prClosed: null,
        issueClosed: null,
      },
    });
    const shown = await view(gamma.id);
    expect(shown.connections?.map((c) => c.repository)).toEqual(['acme/web', 'acme/api']);
    expect(shown.connection?.repository).toBe('acme/web');
    expect(shown.connections?.every((c) => c.statusRules?.prMerged === gamma.done)).toBe(true);
    // Another project's status is refused.
    const other = await project('OTH');
    expect(
      (
        await request(`integrations/github/projects/${gamma.id}/status-rules`, 'PATCH', {
          prClosed: other.done,
        })
      ).status,
    ).toBe(400);

    await ok(await deliver(web, 'pull_request', pullRequest('acme/web', 1, 'GAM-1 web')));
    expect(await statusOf(work)).toBe(gamma.progress);
    await ok(await deliver(api, 'pull_request', pullRequest('acme/api', 7, 'GAM-1 api')));
    // Merging one of the two leaves the task until the other closes.
    await ok(
      await deliver(
        web,
        'pull_request',
        pullRequest('acme/web', 1, 'GAM-1 web', { action: 'closed', merged: true }),
      ),
    );
    expect(await statusOf(work)).toBe(gamma.progress);
    await ok(
      await deliver(
        api,
        'pull_request',
        pullRequest('acme/api', 7, 'GAM-1 api', { action: 'closed', merged: true }),
      ),
    );
    expect(await statusOf(work)).toBe(gamma.done);
    expect(await linksOf(work)).toMatchObject([
      { repo: 'acme/api', number: 7, state: 'merged' },
      { repo: 'acme/web', number: 1, state: 'merged' },
    ]);
  });

  describe('a pull request whose deliveries arrive out of order', () => {
    const moves = async (taskId: string) =>
      (
        await sql`SELECT change->>'requested' AS status_id
          FROM task_activity, jsonb_array_elements(changes) AS change
          WHERE task_id = ${taskId} AND kind = 'updated' AND change->>'field' = 'statusId'
          ORDER BY created_at`
      ).map((row) => row.status_id as string);
    async function setup(key: string, title = `${key}-1 race`) {
      const made = await project(key);
      const work = await task(made.id, 'Race');
      const other = await task(made.id, 'Other');
      const repository = `acme/${key.toLowerCase()}`;
      const connection = await connectWorkspace(repository, [made.id]);
      await ok(
        await request(`integrations/github/projects/${made.id}/status-rules`, 'PATCH', {
          prDraftOpened: made.progress,
          prReadyForReview: made.review,
          prMerged: made.done,
          issueClosed: made.done,
        }),
      );
      const send = (
        action: string,
        options: { draft?: boolean; merged?: boolean; updatedAt?: number } = {},
      ) =>
        deliver(
          connection,
          'pull_request',
          pullRequest(repository, 5, title, { action, ...options }),
        );
      const sendIssue = (action: string, state: 'open' | 'closed', updatedAt: number) =>
        deliver(connection, 'issues', {
          action,
          repository: { full_name: repository },
          issue: { number: 9, title, state, updated_at: new Date(updatedAt).toISOString() },
        });
      return { ...made, work, other, send, sendIssue };
    }

    it('fires the draft rule for an opened that follows a labeled or assigned', async () => {
      const race = await setup('RAC');
      const before = await statusOf(race.work);
      // GitHub reported the labels a moment after the pull request was opened.
      const opened = clock + 1;
      await ok(await race.send('labeled', { draft: true, updatedAt: opened + 1_000 }));
      await ok(await race.send('assigned', { draft: true, updatedAt: opened + 2_000 }));
      expect(await statusOf(race.work)).toBe(before);
      expect(await linksOf(race.work)).toMatchObject([{ number: 5, state: 'draft' }]);
      await ok(await race.send('opened', { draft: true, updatedAt: opened }));
      expect(await moves(race.work)).toEqual([race.progress]);
      // Nothing answers the same opening twice.
      await ok(await race.send('opened', { draft: true }));
      expect(await moves(race.work)).toEqual([race.progress]);
      await ok(await race.send('ready_for_review'));
      expect(await moves(race.work)).toEqual([race.progress, race.review]);
    });

    it('leaves a task where ready_for_review put it when a late opened arrives', async () => {
      const race = await setup('LAT');
      const at = clock + 1;
      await ok(await race.send('opened', { draft: true, updatedAt: at }));
      await ok(await race.send('ready_for_review', { updatedAt: at + 1_000 }));
      expect(await moves(race.work)).toEqual([race.progress, race.review]);
      // GitHub sent the draft's opened again late, as old as the ready report or older.
      await ok(await race.send('opened', { draft: true, updatedAt: at + 1_000 }));
      await ok(await race.send('opened', { draft: true, updatedAt: at }));
      expect(await statusOf(race.work)).toBe(race.review);
      expect(await moves(race.work)).toEqual([race.progress, race.review]);
      expect(await linksOf(race.work)).toMatchObject([{ number: 5, state: 'open' }]);
    });

    it('keeps a merge a late opened of the same second reports as open', async () => {
      const race = await setup('MRG');
      const at = clock + 1;
      await ok(await race.send('closed', { merged: true, updatedAt: at }));
      await ok(await race.send('opened', { updatedAt: at }));
      expect(await moves(race.work)).toEqual([race.done]);
      const [link] = await sql`SELECT state, merged_at FROM task_github_links
        WHERE task_id = ${race.work}`;
      expect(link).toMatchObject({ state: 'merged', merged_at: expect.any(String) });
    });

    it('ignores a stale opened that a task restored from the trash still shows', async () => {
      const race = await setup('TRS', 'TRS-1 TRS-2 race');
      const at = clock + 1;
      await ok(await race.send('labeled', { draft: true, updatedAt: at + 1_000 }));
      await sql`UPDATE tasks SET deleted_at = now() WHERE id = ${race.other}`;
      await ok(await race.send('ready_for_review', { updatedAt: at + 2_000 }));
      await sql`UPDATE tasks SET deleted_at = NULL WHERE id = ${race.other}`;
      // The restored task's link still shows the draft, but GitHub has since reported it ready.
      await ok(await race.send('opened', { draft: true, updatedAt: at }));
      expect(await moves(race.work)).toEqual([race.review]);
      expect(await moves(race.other)).toEqual([]);
    });

    it('fires an issue’s next close when its reopening arrives after it', async () => {
      const race = await setup('ISS');
      const at = clock + 1;
      await ok(await race.sendIssue('opened', 'open', at));
      await ok(await race.sendIssue('closed', 'closed', at + 1_000));
      expect(await moves(race.work)).toEqual([race.done]);
      // Someone reopened the issue and put the task back to work.
      await sql`UPDATE tasks SET status_id = ${race.progress}, closed_at = NULL
        WHERE id = ${race.work}`;
      await ok(await race.sendIssue('labeled', 'open', at + 3_000));
      await ok(await race.sendIssue('closed', 'closed', at + 4_000));
      await ok(await race.sendIssue('reopened', 'open', at + 2_000));
      expect(await moves(race.work)).toEqual([race.done, race.done]);
      expect(await statusOf(race.work)).toBe(race.done);
    });

    it('links an old pull request whose title gains a key without moving its task', async () => {
      const race = await setup('OLD');
      const before = await statusOf(race.work);
      await ok(await race.send('edited'));
      expect(await linksOf(race.work)).toMatchObject([{ number: 5, state: 'open' }]);
      expect(await statusOf(race.work)).toBe(before);
      expect(await moves(race.work)).toEqual([]);
      // Its later changes of state are answered as ever.
      await ok(await race.send('closed', { merged: true }));
      expect(await moves(race.work)).toEqual([race.done]);
    });
  });

  it('links by hand from any repository the project follows, while it is on', async () => {
    const delta = await project('DEL');
    const work = await task(delta.id, 'Linked by hand');
    const one = await connectWorkspace('acme/one', [delta.id]);
    const two = await connectWorkspace('acme/two', [delta.id]);
    await connectWorkspace('acme/unbound', []);
    const link = (url: string) =>
      request(`integrations/github/tasks/${work}/links`, 'POST', { url });
    await ok(await link('https://github.com/acme/one/pull/3'), 201);
    await ok(await link('https://github.com/Acme/Two/issues/4'), 201);
    expect((await link('https://github.com/acme/unbound/pull/1')).status).toBe(409);
    expect((await link('https://github.com/acme/elsewhere/pull/1')).status).toBe(409);
    await ok(
      await request(`${workspaceConnections()}/${two.connection.id}`, 'PATCH', { enabled: false }),
    );
    expect((await link('https://github.com/acme/two/pull/5')).status).toBe(409);
    expect((await linksOf(work)).map((row) => `${row.repo}#${row.number}`)).toEqual([
      'acme/one#3',
      'acme/two#4',
    ]);
    expect(one.connection.projectIds).toEqual([delta.id]);
  });

  describe('single pull request reads on attachment', () => {
    const access = { authMode: 'token', token: 'a-token-of-twenty-characters' };
    const path = (id: string) => `integrations/github/tasks/${id}/links`;
    const url = (repo: string, number = 7) => `https://github.com/${repo}/pull/${number}`;
    afterEach(() => vi.unstubAllGlobals());

    function pendingResponse() {
      let resolve!: (response: Response) => void;
      const promise = new Promise<Response>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    }

    it('refreshes only the attached task, without moving it or duplicating link history', async () => {
      const p = await project('SNA');
      const work = await task(p.id, 'Attached');
      const other = await task(p.id, 'Mentioned');
      const status = await statusOf(work);
      const repo = 'acme/snapshot';
      await connectWorkspace(repo, [p.id], access);
      await ok(
        await request(`integrations/github/projects/${p.id}/status-rules`, 'PATCH', {
          prMerged: p.done,
          prReadyForReview: p.review,
          prClosed: p.done,
        }),
      );
      const attach = () => request(path(work), 'POST', { url: url(repo) });
      const open = pullRequest(repo, 7, 'Simplify setup').pull_request;
      const closed = pullRequest(repo, 7, 'Closed', { action: 'closed' }).pull_request;
      const merged = pullRequest(repo, 7, 'SNA-2 Release', {
        action: 'closed',
        merged: true,
      }).pull_request;
      const github = vi
        .fn()
        .mockRejectedValueOnce(new Error(access.token))
        .mockResolvedValueOnce(Response.json(open))
        .mockResolvedValueOnce(Response.json(closed))
        .mockResolvedValueOnce(Response.json(merged))
        .mockResolvedValueOnce(Response.json(open));
      vi.stubGlobal('fetch', github);
      const first = await (await ok(await attach(), 201)).json();
      expect(first).toMatchObject({ link: { title: 'acme/snapshot#7', state: 'open' } });
      expect(JSON.stringify(first)).not.toContain(access.token);
      for (const [title, state] of [
        ['Simplify setup', 'open'],
        ['Closed', 'closed'],
        ['SNA-2 Release', 'merged'],
      ]) {
        expect(await (await ok(await attach(), 201)).json()).toMatchObject({
          link: { title, state },
          txid: expect.any(Number),
        });
      }
      expect(await (await ok(await attach())).json()).toMatchObject({
        link: { state: 'merged', mergeCommitSha: sha(7), mergedAt: merged.merged_at },
        txid: null,
      });
      expect(await statusOf(work)).toBe(status);
      expect(await linksOf(other)).toEqual([]);
      expect(
        await sql`SELECT head_sha, rule_state FROM task_github_links WHERE task_id = ${work}`,
      ).toEqual([{ head_sha: merged.head.sha, rule_state: null }]);
      expect(
        await sql`SELECT user_id, via_token_name FROM task_activity WHERE task_id = ${work} AND kind = 'updated'`,
      ).toEqual([{ user_id: owner.id, via_token_name: null }]);
    });

    it('checks access before fetching and keeps manual defaults when GitHub cannot answer', async () => {
      const p = await project('SNB');
      const work = await task(p.id, 'Fallback');
      const repo = 'acme/fallback';
      const { connection } = await connectWorkspace(repo, [p.id], access);
      await connectWorkspace('acme/unfollowed', [], access);
      await connectWorkspace('acme/no-token', [p.id]);
      const github = vi.fn();
      vi.stubGlobal('fetch', github);
      const attach = (repo: string, token?: string) =>
        request(path(work), 'POST', { url: url(repo) }, token);
      expect((await attach(repo, stranger.token)).status).toBe(404);
      expect((await attach('acme/unfollowed')).status).toBe(409);
      await ok(await attach('acme/no-token'), 201);
      const change = (enabled: boolean) =>
        request(`${workspaceConnections()}/${connection.id}`, 'PATCH', { enabled });
      await ok(await change(false));
      expect((await attach(repo)).status).toBe(409);
      await ok(await change(true));
      await sql`UPDATE tasks SET deleted_at = now() WHERE id = ${work}`;
      expect((await attach(repo)).status).toBe(404);
      await sql`UPDATE tasks SET deleted_at = null WHERE id = ${work}`;
      expect(github).not.toHaveBeenCalled();
      // An issue is read too (THR-175), and keeps its defaults when GitHub cannot answer.
      await ok(
        await request(path(work), 'POST', { url: `https://github.com/${repo}/issues/1` }),
        201,
      );
      expect(github).toHaveBeenCalledTimes(1);
      github.mockClear();
      const wrong = pullRequest(repo, 99, 'Different PR').pull_request;
      const failures = [
        Response.redirect('https://example.org'),
        new Response(null, { status: 429 }),
        new Response('invalid'),
        Response.json(wrong),
        Response.json({ ...wrong, number: 5, base: { repo: { full_name: 'other/repo' } } }),
      ];
      for (const [index, response] of failures.entries()) {
        github.mockResolvedValueOnce(response);
        const linked = await request(path(work), 'POST', {
          url: url(repo, index + 1),
          title: 'Manual',
          state: 'draft',
        });
        expect(await (await ok(linked, 201)).json()).toMatchObject({
          link: { title: 'Manual', state: 'draft' },
        });
      }
      expect(github).toHaveBeenCalledTimes(failures.length);
    });

    it('neither copies nor returns a link assigned to a different workspace', async () => {
      const p = await project('SNE');
      const first = await task(p.id, 'Existing link');
      const second = await task(p.id, 'New link');
      const repo = 'acme/isolated';
      await connectWorkspace(repo, [p.id], access);
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
      const attach = (id: string) => request(path(id), 'POST', { url: url(repo) });
      await ok(await attach(first), 201);
      // Independent foreign keys permit a link whose workspace disagrees with its project.
      await sql`UPDATE task_github_links SET title = 'Private', workspace_id = (
        SELECT workspace_id FROM workspace_members WHERE user_id = ${stranger.id}
      ) WHERE task_id = ${first}`;
      expect(await (await ok(await attach(second), 201)).json()).toMatchObject({
        link: { workspaceId, title: 'acme/isolated#7' },
      });
      const conflict = await ok(await attach(first), 409);
      expect(await conflict.text()).not.toContain('Private');
    });

    it('keeps a newer concurrent attachment and reconciles checks only for the current head', async () => {
      const p = await project('SND');
      const work = await task(p.id, 'Concurrent calls');
      const repo = 'acme/concurrent';
      await connectWorkspace(repo, [p.id], access);
      const attach = () => request(path(work), 'POST', { url: url(repo) });
      const older = pullRequest(repo, 7, 'Old draft', { draft: true }).pull_request;
      const newer = pullRequest(repo, 7, 'Ready').pull_request;
      const pending = pendingResponse();
      const github = vi
        .fn()
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce(Response.json(newer));
      vi.stubGlobal('fetch', github);
      const slow = attach();
      await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
      const first = mcpTools.link_github.output.parse(await (await ok(await attach(), 201)).json());
      pending.resolve(Response.json(older));
      const replay = await (await ok(await slow)).json();
      expect(first).toMatchObject({ link: { title: 'Ready', state: 'open' } });
      expect(replay).toEqual({ ...first, txid: null });
      expect(
        await sql`SELECT id FROM task_activity WHERE task_id = ${work} AND kind = 'updated'`,
      ).toHaveLength(1);

      await sql`UPDATE task_github_links SET review_decision = 'approved',
        checks_summary = '{"state":"passing","passed":1,"failed":0,"pending":0}'
        WHERE task_id = ${work}`;
      const edit = pullRequest(repo, 7, 'Edited').pull_request;
      github.mockResolvedValueOnce(Response.json(edit));
      expect(await (await ok(await attach(), 201)).json()).toMatchObject({
        link: { title: 'Edited', reviewDecision: 'approved', checksSummary: { passed: 1 } },
      });
      const pushed = pullRequest(repo, 7, 'Pushed').pull_request;
      github.mockResolvedValueOnce(
        Response.json({ ...pushed, head: { ...pushed.head, sha: sha(9999) } }),
      );
      expect(await (await ok(await attach(), 201)).json()).toMatchObject({
        link: { title: 'Pushed', reviewDecision: 'approved', checksSummary: null },
      });
    });

    it('rechecks the binding and an existing link after the network read', async () => {
      const p = await project('SNC');
      const work = await task(p.id, 'Racing');
      const repo = 'acme/racing';
      const { connection } = await connectWorkspace(repo, [p.id], access);
      const attach = () => request(path(work), 'POST', { url: url(repo) });
      const answer = () => Response.json(pullRequest(repo, 7, 'Change').pull_request);
      const github = vi.fn().mockImplementationOnce(answer);
      vi.stubGlobal('fetch', github);
      await ok(await attach(), 201);
      const [link] = await sql`SELECT id FROM task_github_links WHERE task_id = ${work}`;
      for (const change of [
        () => request(`${path(work)}/${link!.id}`, 'DELETE'),
        () =>
          request(`${workspaceConnections()}/${connection.id}`, 'PATCH', {
            token: 'a-different-token-value',
          }),
        () =>
          request(`integrations/github/projects/${p.id}/connections/${connection.id}`, 'DELETE'),
      ]) {
        const pending = pendingResponse();
        github.mockClear().mockReturnValueOnce(pending.promise);
        const linking = attach();
        await vi.waitFor(() => expect(github).toHaveBeenCalledTimes(1));
        await ok(await change());
        pending.resolve(answer());
        expect((await linking).status).toBe(409);
        expect(await linksOf(work)).toEqual([]);
      }
    });
  });

  describe('pull requests and issues for the link picker', () => {
    const access = { authMode: 'token', token: 'a-token-of-twenty-characters' };
    const items = (projectId: string, query = '', token?: string) =>
      request(`integrations/github/projects/${projectId}/items${query}`, 'GET', undefined, token);
    const read = async (response: Response) =>
      githubItemsResponseSchema.parse(await (await ok(response)).json());
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();
    function issue(repo: string, number: number, title: string, extra: object = {}) {
      return {
        number,
        title,
        state: 'open',
        updated_at: at(number),
        repository_url: `https://api.github.com/repos/${repo}`,
        ...extra,
      };
    }
    const pull = (repo: string, number: number, title: string, extra: object = {}) =>
      issue(repo, number, title, { pull_request: { merged_at: null }, ...extra });
    const refused = () =>
      Response.json(
        { message: 'Resource not accessible by personal access token' },
        { status: 403 },
      );
    const urls = (fetcher: ReturnType<typeof vi.fn>) =>
      fetcher.mock.calls.map(([url]) => decodeURIComponent(String(url)));

    beforeEach(async () => (await import('./items')).forgetGithubItems());
    afterEach(() => vi.unstubAllGlobals());

    it('lists recent items for members only, open first, and names repositories without a token', async () => {
      const p = await project('ITA');
      const repo = 'acme/items';
      await connectWorkspace(repo, [p.id], access);
      await connectWorkspace('acme/webhook-only', [p.id]);
      await connectWorkspace('acme/items-unfollowed', [], access);
      const github = vi.fn(async (url: string, _init?: RequestInit) =>
        url.includes('/repos/acme/items/issues?')
          ? Response.json([
              issue(repo, 1, 'Closed bug', { state: 'closed' }),
              pull(repo, 2, 'Merged change', {
                state: 'closed',
                pull_request: { merged_at: at(2) },
              }),
              pull(repo, 3, 'Draft change', { draft: true }),
              issue(repo, 4, 'Open bug'),
              issue('acme/elsewhere', 5, 'Foreign'),
            ])
          : new Response(null, { status: 500 }),
      );
      vi.stubGlobal('fetch', github);
      expect((await items(p.id, '', stranger.token)).status).toBe(404);
      expect((await items(uuidv7())).status).toBe(404);
      expect(github).not.toHaveBeenCalled();
      const answer = await read(await items(p.id));
      expect(answer.items.map((item) => [item.kind, item.number, item.state])).toEqual([
        ['issue', 4, 'open'],
        ['pr', 3, 'draft'],
        ['pr', 2, 'merged'],
        ['issue', 1, 'closed'],
      ]);
      expect(answer.items[0]).toMatchObject({
        repo,
        title: 'Open bug',
        url: `https://github.com/${repo}/issues/4`,
      });
      expect(answer.gaps).toEqual([{ repo: 'acme/webhook-only', reason: 'token' }]);
      expect(JSON.stringify(answer)).not.toContain(access.token);
      expect(github.mock.calls[0]![1]).toMatchObject({
        headers: { Authorization: `Bearer ${access.token}` },
      });
      // Kept a minute: asking again reads nothing from GitHub.
      await read(await items(p.id));
      expect(github).toHaveBeenCalledTimes(1);
    });

    it('offers pull requests alone when the token cannot read issues', async () => {
      const p = await project('ITB');
      const repo = 'acme/no-issues';
      await connectWorkspace(repo, [p.id], access);
      const github = vi.fn(async (url: string) => {
        if (url.includes('/search/')) return Response.json({ items: [pull(repo, 8, 'Ready')] });
        if (url.includes('/issues')) return refused();
        if (url.includes('/pulls?'))
          return Response.json([
            { number: 8, title: 'Ready', state: 'open', updated_at: at(8), draft: false },
            { number: 7, title: 'Shipped', state: 'closed', updated_at: at(7), merged_at: at(7) },
          ]);
        if (url.includes('/pulls/9'))
          return Response.json({ number: 9, title: 'Nine', state: 'open', updated_at: at(9) });
        return new Response('{}', { status: 404 });
      });
      vi.stubGlobal('fetch', github);
      const recent = await read(await items(p.id));
      expect(recent.items.map((item) => [item.kind, item.number, item.state])).toEqual([
        ['pr', 8, 'open'],
        ['pr', 7, 'merged'],
      ]);
      expect(recent.gaps).toEqual([{ repo, reason: 'issues' }]);
      // A number tries the issues API, then pull requests.
      expect((await read(await items(p.id, '?number=9'))).items).toMatchObject([
        { kind: 'pr', number: 9, title: 'Nine' },
      ]);
      expect(await read(await items(p.id, '?number=10'))).toEqual({
        items: [],
        gaps: [{ repo, reason: 'issues' }],
      });
      // Search finds what the token can read, and says issues may be missing.
      expect(await read(await items(p.id, '?q=ready'))).toMatchObject({
        items: [{ number: 8 }],
        gaps: [{ repo, reason: 'issues' }],
      });
    });

    it('searches within followed repositories only, and stops asking while limited', async () => {
      const p = await project('ITC');
      const repo = 'acme/search';
      await connectWorkspace(repo, [p.id], access);
      let limited = false;
      const github = vi.fn(async (url: string) => {
        if (limited)
          return new Response('{}', {
            status: 403,
            headers: { 'X-RateLimit-Remaining': '0', 'Retry-After': '30' },
          });
        if (url.includes('/issues/12')) return Response.json(pull(repo, 12, 'Twelve'));
        if (url.includes('/issues/13')) return new Response('{}', { status: 404 });
        if (url.includes('/pulls/13')) return new Response('{}', { status: 404 });
        return Response.json({
          items: [issue(repo, 3, 'Crash on start'), issue('acme/private', 4, 'Secret')],
        });
      });
      vi.stubGlobal('fetch', github);
      const found = await read(
        await items(p.id, `?q=${encodeURIComponent('crash repo:acme/private')}`),
      );
      expect(found).toEqual({
        items: [expect.objectContaining({ repo, kind: 'issue', number: 3 })],
        gaps: [],
      });
      expect(urls(github)).toEqual([
        `https://api.github.com/search/issues?q=crash repo:${repo}&per_page=20`,
      ]);
      expect((await read(await items(p.id, '?number=12'))).items).toMatchObject([
        { kind: 'pr', number: 12, title: 'Twelve' },
      ]);
      expect(await read(await items(p.id, `?number=13&repo=${repo}`))).toEqual({
        items: [],
        gaps: [],
      });
      // A number GitHub has nothing for yet is asked about again, not kept.
      const asked = github.mock.calls.length;
      await read(await items(p.id, '?number=13'));
      expect(github.mock.calls.length).toBe(asked + 2);
      expect(await read(await items(p.id, '?number=12&repo=acme/other'))).toEqual({
        items: [],
        gaps: [],
      });
      limited = true;
      github.mockClear();
      expect(await read(await items(p.id, '?q=other'))).toEqual({
        items: [],
        gaps: [{ repo, reason: 'limited' }],
      });
      expect(await read(await items(p.id, '?q=more'))).toEqual({
        items: [],
        gaps: [{ repo, reason: 'limited' }],
      });
      expect(github).toHaveBeenCalledTimes(1);
      // The search limit leaves the rest of GitHub's API alone.
      limited = false;
      expect((await read(await items(p.id, '?number=12'))).items).toHaveLength(1);
      github.mockRejectedValue(new Error('offline'));
      expect(await read(await items(p.id))).toEqual({
        items: [],
        gaps: [{ repo, reason: 'unavailable' }],
      });
    });

    it('takes a 404 from issues as a missing permission once the list was refused', async () => {
      const p = await project('ITE');
      const repo = 'acme/hidden-issues';
      await connectWorkspace(repo, [p.id], access);
      const github = vi.fn(async (url: string) => {
        if (url.includes('/pulls?')) return Response.json([]);
        return new Response('{}', { status: 404 });
      });
      vi.stubGlobal('fetch', github);
      expect((await read(await items(p.id))).gaps).toEqual([{ repo, reason: 'issues' }]);
      expect(await read(await items(p.id, '?number=7'))).toEqual({
        items: [],
        gaps: [{ repo, reason: 'issues' }],
      });
    });

    it('keeps answers through a limit, asks nothing for bare qualifiers and fits long searches', async () => {
      const p = await project('ITF');
      const repo = 'acme/a-repository-with-a-rather-long-name-for-searching';
      await connectWorkspace(repo, [p.id], access);
      let limited = false;
      const github = vi.fn(async (url: string) => {
        if (limited)
          return new Response('{}', { status: 403, headers: { 'X-RateLimit-Remaining': '0' } });
        if (url.includes('/search/')) return Response.json({ items: [] });
        return Response.json([issue(repo, 1, 'Recent')]);
      });
      vi.stubGlobal('fetch', github);
      expect((await read(await items(p.id))).items).toHaveLength(1);
      limited = true;
      expect((await read(await items(p.id, '?number=5'))).gaps).toEqual([
        { repo, reason: 'limited' },
      ]);
      // The recent list read before the limit is still offered.
      expect(await read(await items(p.id))).toMatchObject({ items: [{ number: 1 }], gaps: [] });
      limited = false;
      github.mockClear();
      expect(await read(await items(p.id, '?q=org:acme%20-repo:x'))).toEqual({
        items: [],
        gaps: [],
      });
      expect(github).not.toHaveBeenCalled();
      await read(await items(p.id, `?q=${'a'.repeat(200)}`));
      const [searched] = urls(github);
      const q = searched!.slice(searched!.indexOf('?q=') + 3, searched!.indexOf('&per_page='));
      expect(q.length).toBeLessThanOrEqual(256);
      expect(q.endsWith(` repo:${repo}`)).toBe(true);
    });

    it('reads a linked issue’s title and state, and keeps the defaults without Issues: Read', async () => {
      const p = await project('ITD');
      const work = await task(p.id, 'Issue links');
      const repo = 'acme/issue-links';
      await connectWorkspace(repo, [p.id], access);
      const github = vi.fn(async (url: string) => {
        if (url.endsWith('/issues/1'))
          return Response.json(issue(repo, 1, 'Real title', { state: 'closed' }));
        if (url.endsWith('/issues/2')) return Response.json(pull(repo, 2, 'A pull request'));
        return refused();
      });
      vi.stubGlobal('fetch', github);
      const link = (number: number) =>
        request(`integrations/github/tasks/${work}/links`, 'POST', {
          url: `https://github.com/${repo}/issues/${number}`,
        });
      expect(await (await ok(await link(1), 201)).json()).toMatchObject({
        link: { kind: 'issue', title: 'Real title', state: 'closed' },
      });
      expect(await (await ok(await link(2), 201)).json()).toMatchObject({
        link: { kind: 'issue', title: `${repo}#2`, state: 'open' },
      });
      expect(await (await ok(await link(3), 201)).json()).toMatchObject({
        link: { kind: 'issue', title: `${repo}#3`, state: 'open' },
      });
      expect(urls(github)).toEqual(
        [1, 2, 3].map((n) => `https://api.github.com/repos/${repo}/issues/${n}`),
      );
    });
  });

  it('imports history per project and repository, one run at a time', async () => {
    const epsilon = await project('EPS');
    const web = await connectWorkspace('acme/hist-web', [epsilon.id], {
      authMode: 'token',
      token: 'a-token-of-twenty-characters',
    });
    const api = await connectWorkspace('acme/hist-api', [epsilon.id], {
      authMode: 'token',
      token: 'a-token-of-twenty-characters',
    });
    const work = await task(epsilon.id, 'Imported');
    const requests: string[] = [];
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = false;
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      requests.push(url.pathname);
      if (hold) await held;
      const pulls = url.pathname.endsWith('/pulls');
      const repo = url.pathname.split('/').slice(2, 4).join('/');
      return Response.json(
        pulls ? [{ ...pullRequest(repo, 2, `EPS-1 from ${repo}`).pull_request }] : [],
      );
    });
    try {
      const backfill = (connectionId?: string) =>
        request(
          `integrations/github/projects/${epsilon.id}/${connectionId ? `connections/${connectionId}/` : ''}backfill`,
          'POST',
        );
      expect(await (await ok(await backfill(api.connection.id))).json()).toMatchObject({
        linksAdded: 1,
      });
      expect(requests.every((path) => path.startsWith('/repos/acme/hist-api/'))).toBe(true);
      // Without a repository named, the one the project followed first.
      requests.length = 0;
      expect(await (await ok(await backfill())).json()).toMatchObject({ linksAdded: 1 });
      expect(requests.every((path) => path.startsWith('/repos/acme/hist-web/'))).toBe(true);
      expect((await linksOf(work)).map((row) => row.repo)).toEqual([
        'acme/hist-api',
        'acme/hist-web',
      ]);

      hold = true;
      const first = backfill(web.connection.id);
      await vi.waitFor(() => expect(requests.length).toBeGreaterThan(2));
      expect((await backfill(web.connection.id)).status).toBe(409);
      release();
      await ok(await first);
      hold = false;

      const unbound = await connectWorkspace('acme/hist-none', [], {
        authMode: 'token',
        token: 'a-token-of-twenty-characters',
      });
      expect((await backfill(unbound.connection.id)).status).toBe(404);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('keeps the project routes working for clients that know one repository', async () => {
    const zeta = await project('ZET');
    const eta = await project('ETA');
    const projectPath = (id: string) => `integrations/github/projects/${id}`;
    const first = githubConnectResponseSchema.parse(
      await (
        await ok(await request(projectPath(zeta.id), 'POST', { repository: 'acme/legacy' }), 201)
      ).json(),
    );
    expect(first.secret).toMatch(/^throw_ghsec_/);
    expect((await request(projectPath(zeta.id), 'POST', { repository: 'acme/x' })).status).toBe(
      409,
    );
    // A repository the workspace already connects is shared, with no secret shown again.
    const second = githubConnectResponseSchema.parse(
      await (
        await ok(await request(projectPath(eta.id), 'POST', { repository: 'Acme/Legacy' }), 201)
      ).json(),
    );
    expect(second.secret).toBeNull();
    expect(second.connection).toMatchObject({ id: first.connection.id, projectId: eta.id });
    await ok(await request(projectPath(eta.id), 'PATCH', { statusRules: { prMerged: eta.done } }));
    expect((await view(zeta.id)).statusRules?.prMerged).toBeNull();

    // Disconnecting one project leaves the connection to the other.
    await ok(await request(projectPath(zeta.id), 'DELETE'), 204);
    expect((await view(zeta.id)).connection).toBeNull();
    const made = { secret: first.secret!, connection: first.connection };
    expect((await deliver(made, 'ping', { repository: { full_name: 'acme/legacy' } })).status).toBe(
      200,
    );
    // The last one deletes it and forgets the project's rules.
    await ok(await request(projectPath(eta.id), 'DELETE'), 204);
    expect((await deliver(made, 'ping', { repository: { full_name: 'acme/legacy' } })).status).toBe(
      404,
    );
    expect(await sql`SELECT 1 FROM project_github_settings WHERE project_id = ${eta.id}`).toEqual(
      [],
    );
  });
});

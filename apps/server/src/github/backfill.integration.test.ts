import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  githubBackfillResultSchema,
  githubConnectionResponseSchema,
  githubReleaseWriteSchema,
  STARTER_STATUSES,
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
const sha = (n: number) => n.toString(16).padStart(40, '0');
const day = (n: number) => new Date(Date.UTC(2026, 0, n)).toISOString();
/** A day as Postgres prints it in raw rows. */
const stored = (n: number) => `2026-01-${String(n).padStart(2, '0')} 00:00:00+00`;
const nothing = {
  prsScanned: 0,
  linksAdded: 0,
  linksUpdated: 0,
  releasesSynced: 0,
  bindingsAdded: 0,
  truncated: false,
};

type Commit = { sha: string; commit: { message: string } };
/** What the fake GitHub holds. */
type History = {
  pulls: unknown[][];
  releases: unknown[][];
  ranges: Record<string, { total_commits: number; commits: Commit[] }>;
  /** `tag sha` pairs that hold; unlisted tags are unknown to GitHub. */
  contains: Record<string, string[]>;
  fail?: (url: URL) => Response | Promise<Response> | undefined;
};
const pull = (
  number: number,
  title: string,
  merged: number | null,
  extra: Record<string, unknown> = {},
) => ({
  number,
  title,
  body: null,
  state: merged ? 'closed' : 'open',
  draft: false,
  updated_at: day(merged ?? 25),
  merged_at: merged ? day(merged) : null,
  merge_commit_sha: sha(number),
  head: { ref: `branch-${number}`, sha: sha(1000 + number) },
  ...extra,
});
const release = (tag: string, published: number | null, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  name: `Release ${tag}`,
  target_commitish: 'main',
  draft: published === null,
  prerelease: false,
  published_at: published === null ? null : day(published),
  ...extra,
});
const commit = (number: number, message = 'change'): Commit => ({
  sha: sha(number),
  commit: { message },
});
const range = (...commits: Commit[]) => ({ total_commits: commits.length, commits });

// Run inside the worktree stack. Each suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)('GitHub backfill against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_backfill_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let stranger: { id: string; token: string };
  let workspaceId: string;
  let projectId: string;
  let review: string;
  let history: History;
  let requests: string[];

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
  async function ok(response: Response, status = 201) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response;
  }
  async function task(title: string) {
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
    );
    return id;
  }
  const managed = () => `integrations/github/projects/${projectId}`;
  const connect = (body: object = { authMode: 'token', token: 'a-token-of-twenty-characters' }) =>
    request(managed(), 'POST', { repository: 'Acme/App', ...body });
  const canBackfill = async () =>
    githubConnectionResponseSchema.parse(await (await request(managed())).json()).connection
      ?.canBackfill;
  const post = (token?: string) => request(`${managed()}/backfill`, 'POST', undefined, token);
  async function backfill() {
    return githubBackfillResultSchema.parse(await (await ok(await post(), 200)).json());
  }
  const links = () =>
    sql`SELECT task_id, number, state, title, branch, head_sha, merge_commit_sha, merged_at
        FROM task_github_links WHERE project_id = ${projectId} ORDER BY number, task_id`;
  async function bound() {
    const rows = await sql`
      SELECT t.number, r.tag_name, b.matched_by FROM task_github_releases b
      JOIN tasks t ON t.id = b.task_id JOIN github_releases r ON r.id = b.release_id
      WHERE b.project_id = ${projectId} ORDER BY t.number, r.tag_name`;
    return rows.map((row) => `${row.number} ${row.tag_name} ${row.matched_by}`);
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
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
  }, 60_000);
  beforeEach(async () => {
    history = { pulls: [[]], releases: [[]], ranges: {}, contains: {} };
    requests = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const url = new URL(input);
      requests.push(url.pathname.replace('/repos/acme/app/', ''));
      const failed = await history.fail?.(url);
      if (failed) return failed;
      const list = /\/(pulls|releases)$/.exec(url.pathname)?.[1] as 'pulls' | 'releases';
      if (list) {
        const page = Number(url.searchParams.get('page'));
        const next = history[list].length > page;
        return Response.json(history[list][page - 1] ?? [], {
          headers: next ? { Link: '<https://api.github.com/x>; rel="next"' } : {},
        });
      }
      const compare = decodeURIComponent(url.pathname.split('/compare/')[1]!);
      const [base, head] = compare.split('...') as [string, string];
      if (history.ranges[compare]) return Response.json(history.ranges[compare]);
      if (!history.contains[head]) return new Response('{}', { status: 404 });
      return Response.json({
        status: history.contains[head].includes(base) ? 'ahead' : 'diverged',
      });
    });
    projectId = uuidv7();
    const ids = STARTER_STATUSES.map(() => uuidv7());
    review = ids.at(-1)!;
    await ok(
      await request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key: 'THR',
        name: 'Backfill',
        color: 'teal',
        icon: null,
        position: 'a0',
        statuses: STARTER_STATUSES.map((status, i) => ({
          ...status,
          id: ids[i],
          position: 'a0',
          isDefault: true,
        })),
      }),
    );
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });
  // Keys are unique in a workspace, so each test gives its project's up.
  let retired = 0;
  afterEach(async () => {
    await sql`UPDATE projects SET key = ${`Z${++retired}`} WHERE id = ${projectId}`;
  });

  it('needs membership, an active project and a connection that is on with a token', async () => {
    expect((await post(stranger.token)).status).toBe(404);
    const unconnected = await post();
    expect(unconnected.status).toBe(422);
    expect(await unconnected.json()).toEqual({ error: 'Connect the project to GitHub first.' });
    await ok(await connect({}));
    expect(await canBackfill()).toBe(false);
    const tokenless = await post();
    expect(tokenless.status).toBe(422);
    expect(await tokenless.text()).toMatch(/access token/);
    await ok(
      await request(managed(), 'PATCH', { token: 'a-token-of-twenty-characters', enabled: false }),
      200,
    );
    expect((await post()).status).toBe(409);
    await ok(await request(managed(), 'PATCH', { enabled: true }), 200);
    expect(await canBackfill()).toBe(true);
    expect(await backfill()).toEqual(nothing);
    await sql`UPDATE github_connections SET encrypted_token = 'v1.x.y' WHERE project_id = ${projectId}`;
    expect((await post()).status).toBe(422);
    await sql`UPDATE projects SET deleted_at = now() WHERE id = ${projectId}`;
    expect((await post()).status).toBe(404);
    expect(requests).toHaveLength(2);
  });

  it('links past pull requests without rules, history or outbound webhooks', async () => {
    const first = await task('First');
    const second = await task('Second');
    const third = await task('Third');
    const trashed = await task('Trashed');
    await sql`UPDATE tasks SET deleted_at = now() WHERE id = ${trashed}`;
    await ok(await connect());
    await ok(
      await request(managed(), 'PATCH', {
        statusRules: { prMerged: review, prClosed: review, prReadyForReview: review },
      }),
      200,
    );
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, 'Receiver', 'https://example.com', 'x', false)`;
    const queued = async () =>
      (await sql`SELECT count(*)::int AS n FROM webhook_deliveries`)[0]!.n as number;
    // A link made by hand is announced, so the receiver does follow this project.
    await ok(
      await request(`integrations/github/tasks/${third}/links`, 'POST', {
        url: 'https://github.com/acme/app/pull/3',
      }),
    );
    expect(await queued()).toBe(1);
    const state = () => sql`SELECT id, status_id, position, closed_at, updated_at FROM tasks
      WHERE project_id = ${projectId} ORDER BY id`;
    const log = () => sql`SELECT id FROM task_activity WHERE project_id = ${projectId} ORDER BY id`;
    const before = [await state(), await log()];
    history.pulls = [
      [
        pull(1, 'feat: one (THR-1)', 5),
        pull(2, 'Untitled', null, { draft: true, head: { ref: 'thr-2-work', sha: sha(1002) } }),
        // Named nowhere, but linked by hand.
        pull(3, 'Real title', 6),
        pull(4, 'Mentions', null, { state: 'closed', body: 'Part of THR-1, THR-2 and OPS-3.' }),
        pull(5, 'chore: THR-4 is in the trash, THR-99 is nothing', 7),
        { number: 6, unreadable: true },
      ],
      // Read again after it was pushed to the next page.
      [pull(1, 'feat: one (THR-1)', 5)],
    ];
    expect(await backfill()).toEqual({ ...nothing, prsScanned: 5, linksAdded: 4, linksUpdated: 1 });
    expect(await links()).toMatchObject([
      {
        task_id: first,
        number: 1,
        state: 'merged',
        title: 'feat: one (THR-1)',
        branch: 'branch-1',
        head_sha: sha(1001),
        merge_commit_sha: sha(1),
        merged_at: stored(5),
      },
      { task_id: second, number: 2, state: 'draft', branch: 'thr-2-work' },
      { task_id: third, number: 3, state: 'merged', title: 'Real title' },
      { task_id: first, number: 4, state: 'closed' },
      { task_id: second, number: 4, state: 'closed' },
    ]);
    expect([await state(), await log()]).toEqual(before);
    expect(await queued()).toBe(1);

    const rows =
      await sql`SELECT * FROM task_github_links WHERE project_id = ${projectId} ORDER BY id`;
    expect(await backfill()).toEqual({ ...nothing, prsScanned: 5 });
    expect(
      await sql`SELECT * FROM task_github_links WHERE project_id = ${projectId} ORDER BY id`,
    ).toEqual(rows);
  });

  it('refreshes stale links and leaves ones a delivery updated since', async () => {
    await task('One');
    await ok(await connect());
    history.pulls = [[pull(1, 'THR-1', null), pull(2, 'THR-1', null)]];
    expect((await backfill()).linksAdded).toBe(2);
    await sql`UPDATE task_github_links SET source_updated_at = ${day(28)}, title = 'Newer' WHERE number = 1`;
    history.pulls = [
      [pull(1, 'Stale', 26), pull(2, 'No longer named', 26, { updated_at: day(26) })],
    ];
    expect(await backfill()).toMatchObject({ linksAdded: 0, linksUpdated: 1 });
    expect(await links()).toMatchObject([
      { number: 1, title: 'Newer', state: 'open' },
      { number: 2, title: 'No longer named', state: 'merged' },
    ]);
    // Pushed to and commented on since: kept, though no link shows it.
    history.pulls = [
      [
        pull(2, 'No longer named', 26, {
          updated_at: day(27),
          head: { ref: 'branch-2', sha: sha(5) },
        }),
      ],
    ];
    expect(await backfill()).toEqual({ ...nothing, prsScanned: 1 });
    expect(await links()).toMatchObject([{ number: 1 }, { number: 2, head_sha: sha(5) }]);
  });

  it('imports releases, taking over tags and hand-made records but not shipped ones for a draft', async () => {
    await ok(await connect());
    for (const [tagName, name] of [
      ['v1', 'Our name'],
      ['v9', 'Only here'],
    ])
      await ok(
        await request(`${managed()}/releases`, 'POST', {
          repo: 'acme/app',
          tagName,
          name,
          publishedAt: day(1),
        }),
      );
    const insertTag = (tag: string) => sql`
      INSERT INTO github_releases (id, workspace_id, project_id, repo, tag_name, observed_tag_sha,
        url, target_commitish, source, is_draft, is_prerelease, published_at)
      VALUES (${uuidv7()}, ${workspaceId}, ${projectId}, 'acme/app', ${tag}, NULL,
        'https://github.com/x', ${sha(50)}, 'tag', false, false, ${day(2)})`;
    await insertTag('v2');
    await insertTag('v3');
    const read = () => sql`
      SELECT id, tag_name, name, source, is_draft, is_prerelease, published_at, observed_tag_sha,
        target_commitish, url, updated_at
      FROM github_releases WHERE project_id = ${projectId} ORDER BY tag_name`;
    const before = await read();
    history.releases = [
      [release('v5', null), release('v4', 14, { prerelease: true }), release('v3', null)],
      [
        release('v2', 12),
        release('v1', 11, { name: '' }),
        release('v4', null, { name: 'Abandoned draft' }),
      ],
    ];
    expect(await backfill()).toEqual({ ...nothing, releasesSynced: 4 });
    const after = await read();
    expect(after).toMatchObject([
      {
        id: before[0]!.id,
        tag_name: 'v1',
        name: 'Our name',
        source: 'release',
        published_at: stored(11),
        target_commitish: 'main',
      },
      {
        id: before[1]!.id,
        tag_name: 'v2',
        name: 'Release v2',
        source: 'release',
        published_at: stored(12),
        observed_tag_sha: sha(50),
        url: 'https://github.com/acme/app/releases/tag/v2',
      },
      before[2]!,
      { tag_name: 'v4', name: 'Release v4', is_prerelease: true, is_draft: false },
      { tag_name: 'v5', is_draft: true, published_at: null },
      before[3]!,
    ]);
    expect(await backfill()).toEqual(nothing);
    expect(await read()).toEqual(after);
    // Unpublished on GitHub since.
    history.releases = [[release('v4', null)]];
    expect(await backfill()).toEqual({ ...nothing, releasesSynced: 1 });
    expect((await read())[3]).toMatchObject({ is_draft: true, published_at: null });
  });

  it('binds tasks to the earliest release that shipped them, once', async () => {
    const ids: string[] = [];
    for (let n = 1; n <= 8; n++) ids.push(await task(`Task ${n}`));
    await ok(await connect());
    history.pulls = [
      [
        pull(1, 'THR-1', 2),
        pull(2, 'THR-2', 11),
        // Merged before v2 was published, but cut into v3.
        pull(3, 'THR-3', 19),
        pull(4, 'THR-4', 12, { merge_commit_sha: sha(999) }),
        pull(5, 'THR-5', 13),
        pull(6, 'THR-6', 26),
        pull(7, 'THR-7', 12),
        // The second pull request of a task v1 already shipped.
        pull(8, 'THR-1 again', 21),
        pull(9, 'THR-8', null),
      ],
    ];
    history.releases = [
      [
        release('v4-draft', null),
        release('v3', 25),
        release('v2', 20),
        release('v1', 10, { prerelease: true }),
      ],
    ];
    history.contains = { v1: [sha(1)] };
    history.ranges = {
      // Task 4's commit was rewritten, and its subject still names it.
      'v1...v2': range(commit(2), commit(70, 'fix: four (THR-4)'), commit(5)),
      'v2...v3': range(commit(3), commit(7), commit(8)),
    };
    // A member chose a release for tasks 5 and 7 before the import.
    const manual = githubReleaseWriteSchema.parse(
      await (
        await ok(
          await request(`${managed()}/releases`, 'POST', {
            repo: 'acme/app',
            tagName: 'v3',
            publishedAt: day(25),
          }),
        )
      ).json(),
    );
    for (const index of [4, 6])
      await ok(await request(`${managed()}/releases/${manual.id}/tasks/${ids[index]}`, 'PUT'), 200);
    const held =
      await sql`SELECT * FROM task_github_releases WHERE project_id = ${projectId} ORDER BY id`;
    expect(await backfill()).toEqual({
      prsScanned: 9,
      linksAdded: 9,
      linksUpdated: 0,
      releasesSynced: 4,
      bindingsAdded: 4,
      truncated: false,
    });
    expect(await bound()).toEqual([
      '1 v1 ancestry',
      '2 v2 ancestry',
      '3 v3 ancestry',
      '4 v2 ancestry',
      '5 v3 manual',
      '7 v3 manual',
    ]);
    expect(
      await sql`SELECT * FROM task_github_releases WHERE matched_by = 'manual' AND project_id = ${projectId} ORDER BY id`,
    ).toEqual(held);
    expect(requests.filter((path) => path.startsWith('compare/'))).toEqual([
      `compare/${sha(1)}...v1`,
      'compare/v1...v2',
      'compare/v2...v3',
    ]);

    // Nothing waits for a release but task 6, which merged after the last, so nothing is asked.
    requests = [];
    expect(await backfill()).toEqual({ ...nothing, prsScanned: 9 });
    expect(requests).toEqual(['pulls', 'releases']);
  });

  it('goes by publication times when GitHub cannot compare, and gives nothing to a release recorded by hand', async () => {
    for (let n = 1; n <= 3; n++) await task(`Task ${n}`);
    await ok(await connect());
    await ok(
      await request(`${managed()}/releases`, 'POST', {
        repo: 'acme/app',
        tagName: 'by-hand',
        publishedAt: day(14),
      }),
    );
    history.pulls = [[pull(1, 'THR-1', 2), pull(2, 'THR-2', 12), pull(3, 'THR-3', 13)]];
    history.releases = [[release('v2', 20), release('v1', 10)]];
    // GitHub lists only the end of a long range, then answers for one commit.
    history.ranges = { 'v1...v2': { total_commits: 300, commits: [commit(90)] } };
    history.contains = { v2: [sha(3)] };
    expect((await backfill()).bindingsAdded).toBe(2);
    expect(await bound()).toEqual(['1 v1 window', '3 v2 ancestry']);
  });

  it('keeps what it bound when the rate limit stops it, and goes on from there', async () => {
    for (let n = 1; n <= 2; n++) await task(`Task ${n}`);
    await ok(await connect());
    history.pulls = [[pull(1, 'THR-1', 2), pull(2, 'THR-2', 12)]];
    history.releases = [[release('v2', 20), release('v1', 10)]];
    history.contains = { v1: [sha(1)] };
    history.fail = (url) =>
      url.pathname.endsWith('/v1...v2')
        ? new Response('{}', { status: 429, headers: { 'Retry-After': '30' } })
        : undefined;
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
    // v2's window would hold task 2, but only GitHub can say.
    expect(await bound()).toEqual(['1 v1 ancestry']);
    history.fail = undefined;
    history.ranges = { 'v1...v2': range(commit(2)) };
    expect(await backfill()).toEqual({ ...nothing, prsScanned: 2, bindingsAdded: 1 });
    expect(await bound()).toEqual(['1 v1 ancestry', '2 v2 ancestry']);
  });

  it('reports what it did not read, and binds nothing before it', async () => {
    for (let n = 1; n <= 2; n++) await task(`Task ${n}`);
    await ok(await connect());
    history.pulls = Array.from({ length: 6 }, (_, page) =>
      page === 0 ? [pull(1, 'THR-1', 5), pull(2, 'THR-2', 12)] : [],
    );
    history.releases = [[release('v2', 20)], [release('v1', 10)], [], []];
    history.ranges = { 'v1...v2': range(commit(2)) };
    expect(await backfill()).toEqual({
      prsScanned: 2,
      linksAdded: 2,
      linksUpdated: 0,
      releasesSynced: 2,
      bindingsAdded: 1,
      truncated: true,
    });
    expect(await bound()).toEqual(['2 v2 ancestry']);
    expect(requests.filter((path) => path === 'pulls')).toHaveLength(5);
    expect(requests.filter((path) => path === 'releases')).toHaveLength(3);
  });

  it('changes nothing when GitHub refuses, and passes on its wait', async () => {
    await task('One');
    await ok(await connect());
    history.pulls = [[pull(1, 'THR-1', 5)]];
    history.fail = (url) =>
      url.pathname.endsWith('/releases')
        ? new Response('{}', { status: 403, headers: { 'Retry-After': '30' } })
        : undefined;
    const limited = await post();
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
    expect(limited.headers.get('cache-control')).toBe('no-store');
    history.fail = () => new Response('{}', { status: 401 });
    const refused = await post();
    expect(refused.status).toBe(422);
    expect(await refused.text()).not.toContain('a-token-of');
    history.fail = () => Promise.reject(new TypeError('offline'));
    expect((await post()).status).toBe(502);
    expect(await links()).toEqual([]);
    // A refusal does not leave the import marked as running.
    history.fail = undefined;
    expect((await backfill()).linksAdded).toBe(1);
  });

  it('runs once at a time, and stops when the connection changes meanwhile', async () => {
    await task('One');
    await ok(await connect());
    history.pulls = [[pull(1, 'THR-1', 5)]];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    history.fail = () => gate.then(() => undefined) as Promise<never>;
    const first = post();
    await expect.poll(() => requests.length).toBe(1);
    const second = await post();
    expect(second.status).toBe(409);
    expect(await second.text()).toMatch(/already running/);
    await ok(await request(managed(), 'PATCH', { repository: 'acme/other' }), 200);
    release();
    const stopped = await first;
    expect(stopped.status).toBe(409);
    expect(await stopped.text()).toMatch(/changed during/);
    expect(await links()).toEqual([]);
  });
});

import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { API_PROTOCOL_HEADER, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import sharp from 'sharp';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const link = (href: string) => ({ type: 'link', href, content: [text(href)] });
const doc = (...content: object[]) => [{ type: 'paragraph', content, children: [] }];

type Account = { id: string; token: string };

// Run inside the worktree stack. Each suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)('link previews against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_link_previews_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: Account;
  let stranger: Account;
  let workspaceId: string;
  let projectId: string;
  let pages: Server;
  let site: string;
  let image: Buffer;
  let previews: typeof import('./index');

  function request(path: string, method = 'GET', payload?: unknown, as: Account | null = owner) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(as ? { Authorization: `Bearer ${as.token}` } : {}),
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  async function ok(response: Response, status = 200) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json() as Promise<Record<string, unknown>>;
  }
  async function signUp(name: string): Promise<Account> {
    const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ name, email: `${randomUUID()}@example.com`, password: 'password123' }),
    });
    expect(response.status).toBe(200);
    return {
      ...signupResponse.parse(await response.json()).user,
      token: response.headers.get('set-auth-token')!,
    };
  }
  async function createTask(description: object[] | null) {
    const id = uuidv7();
    await ok(
      await request('tasks', 'POST', {
        id,
        projectId,
        title: 'Read up',
        description,
        descriptionVersion: description ? uuidv7() : null,
        position: 'a0',
        parentId: null,
      }),
      201,
    );
    return id;
  }
  async function rows() {
    return sql<{ url: string; status: string; title: string | null }[]>`
      SELECT url, status, title FROM link_previews WHERE workspace_id = ${workspaceId}
      ORDER BY url`;
  }
  const statusOf = async (url: string) => (await rows()).find((row) => row.url === url)?.status;

  beforeAll(async () => {
    image = await sharp({
      create: { width: 400, height: 200, channels: 4, background: '#2266ee' },
    })
      .png()
      .toBuffer();
    pages = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      if (path === '/article') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><head><title>Fallback</title>
          <meta property="og:title" content="An article">
          <meta property="og:description" content="What it says">
          <meta property="og:image" content="/card.png">
          <meta name="theme-color" content="#ff5500">
          <link rel="icon" href="/icon.png"></head><body></body></html>`);
      } else if (path === '/card.png' || path === '/icon.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(image);
      } else {
        res.writeHead(404).end();
      }
    });
    await new Promise<void>((done) => pages.listen(0, '127.0.0.1', done));
    site = `http://pages.example:${(pages.address() as AddressInfo).port}`;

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
    previews = await import('./index');
    env.REGISTRATION = 'open';
    env.LINK_PREVIEWS = true;
    owner = await signUp('Owner');
    stranger = await signUp('Stranger');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    projectId = uuidv7();
    await ok(
      await request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key: 'LNK',
        name: 'Links',
        color: 'teal',
        icon: null,
        position: 'a0',
        statuses: STARTER_STATUSES.map((starter) => ({
          ...starter,
          id: uuidv7(),
          position: 'a0',
          isDefault: true,
        })),
      }),
      201,
    );
  }, 60_000);
  afterAll(async () => {
    // Setup may have failed before the page server started.
    if (pages) await new Promise<void>((done) => pages.close(() => done()));
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('queues the links of a new task, an edited description and comments', async () => {
    const taskId = await createTask(
      doc(text('See https://a.example/one#part and '), link('throw-mention:user:x')),
    );
    expect(await statusOf('https://a.example/one')).toBe('pending');
    expect((await rows()).map((row) => row.url)).toEqual(['https://a.example/one']);

    const [task] = await sql`SELECT description_version FROM tasks WHERE id = ${taskId}`;
    await ok(
      await request(`tasks/${taskId}`, 'PATCH', {
        changeId: uuidv7(),
        changes: {
          description: {
            before: task!.description_version,
            after: { version: uuidv7(), document: doc(link('https://b.example/two')) },
          },
        },
      }),
    );
    expect(await statusOf('https://b.example/two')).toBe('pending');

    const commentId = uuidv7();
    await ok(
      await request('comments', 'POST', {
        id: commentId,
        taskId,
        body: doc(text('Also https://c.example/three')),
      }),
      201,
    );
    expect(await statusOf('https://c.example/three')).toBe('pending');
    await ok(
      await request(`comments/${commentId}`, 'PATCH', {
        body: doc(text('Rather https://d.example/four')),
      }),
    );
    expect(await statusOf('https://d.example/four')).toBe('pending');
  });

  it('queues the links an MCP agent writes in Markdown', async () => {
    const { createTaskTool, addCommentTool } = await import('../mcp/write');
    const made = await ok(await request('mcp-tokens', 'POST', { name: 'Agent', workspaceId }), 201);
    const { id: tokenId } = made.metadata as { id: string };
    const [token] = await sql`SELECT agent_id FROM mcp_tokens WHERE id = ${tokenId}`;
    const actor = {
      userId: owner.id,
      workspaceId,
      viaTokenName: 'Agent',
      tokenId,
      viaAgentId: token!.agent_id as string,
      agentName: 'Agent',
      access: 'full' as const,
      projectIds: null,
    };
    const { task } = await createTaskTool(actor, {
      projectId,
      title: 'From an agent',
      description: 'Read [the docs](https://mcp.example/docs).',
    } as Parameters<typeof createTaskTool>[1]);
    expect(await statusOf('https://mcp.example/docs')).toBe('pending');
    await addCommentTool(actor, {
      task: task.id,
      body: 'And <https://mcp.example/more>',
    } as Parameters<typeof addCommentTool>[1]);
    expect(await statusOf('https://mcp.example/more')).toBe('pending');
  });

  it('fetches a page, stores its images and serves them without a session', async () => {
    const url = `${site}/article`;
    await createTask(doc(link(url)));
    const { linkPreviewPolicy } = await import('./safeFetch');
    // Every name resolves to the test server, which only the test policy may reach.
    await previews.fetchAndSave(url, {
      policy: linkPreviewPolicy(true),
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const [row] = await sql`SELECT * FROM link_previews WHERE url = ${url}`;
    expect(row).toMatchObject({
      status: 'ready',
      title: 'An article',
      description: 'What it says',
      image_width: 400,
      image_height: 200,
      // The page's theme color, #ff5500, rather than its blue icon.
      hue: 39,
    });
    expect(row!.image_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.icon_hash).toMatch(/^[0-9a-f]{64}$/);

    const asset = await app.request(
      `http://localhost:3000/api/link-previews/assets/${row!.image_hash}`,
    );
    expect(asset.status).toBe(200);
    expect(asset.headers.get('content-type')).toBe('image/webp');
    expect(asset.headers.get('cache-control')).toContain('immutable');
    expect((await sharp(Buffer.from(await asset.arrayBuffer())).metadata()).format).toBe('webp');
    const icon = await app.request(
      `http://localhost:3000/api/link-previews/assets/${row!.icon_hash}`,
    );
    expect(icon.headers.get('content-type')).toBe('image/png');
    expect(
      (await app.request(`http://localhost:3000/api/link-previews/assets/${'0'.repeat(64)}`))
        .status,
    ).toBe(404);
    expect((await app.request('http://localhost:3000/api/link-previews/assets/nope')).status).toBe(
      400,
    );
  });

  it('saves a page it cannot reach as failed, without reaching private addresses', async () => {
    const url = `${site}/article?private`;
    await createTask(doc(link(url)));
    // A server's policy: the test server is on loopback.
    const { linkPreviewPolicy } = await import('./safeFetch');
    await previews.fetchAndSave(url, {
      policy: linkPreviewPolicy(false),
      resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    expect(await statusOf(url)).toBe('failed');
  });

  it('retries failed previews on refresh, for members only', async () => {
    const url = 'https://refresh.example/';
    await createTask(doc(link(url)));
    await sql`UPDATE link_previews SET status = 'failed', fetched_at = now() WHERE url = ${url}`;
    // Linked again within a day, a failed preview waits.
    await createTask(doc(link(url)));
    expect(await statusOf(url)).toBe('failed');

    expect(
      (await request('link-previews/refresh', 'POST', { workspaceId, url }, stranger)).status,
    ).toBe(404);
    expect(await statusOf(url)).toBe('failed');
    expect(
      (await request('link-previews/refresh', 'POST', { workspaceId, url }, null)).status,
    ).toBe(401);
    const refreshed = await ok(
      await request('link-previews/refresh', 'POST', { workspaceId, url: `${url}#frag` }),
    );
    expect(refreshed.txid).toEqual(expect.any(Number));
    expect(await statusOf(url)).toBe('pending');
    expect(
      (await request('link-previews/refresh', 'POST', { workspaceId, url: 'mailto:a@b.c' })).status,
    ).toBe(400);

    // Older than a day, linking again retries it.
    await sql`UPDATE link_previews SET status = 'failed', fetched_at = now() - interval '2 days'
      WHERE url = ${url}`;
    await createTask(doc(link(url)));
    expect(await statusOf(url)).toBe('pending');
  });

  it('previews a draft’s links on request, for members only, leaving existing previews alone', async () => {
    const fresh = 'https://draft.example/a';
    const ready = 'https://draft.example/ready';
    await sql`INSERT INTO link_previews (workspace_id, url, status, fetched_at)
      VALUES (${workspaceId}, ${ready}, 'ready', now())`;
    const body = { workspaceId, urls: [`${fresh}#top`, ready, 'mailto:a@b.c'] };
    expect((await request('link-previews', 'POST', body, stranger)).status).toBe(404);
    expect((await request('link-previews', 'POST', body, null)).status).toBe(401);
    expect(await statusOf(fresh)).toBeUndefined();
    const requested = await ok(await request('link-previews', 'POST', body));
    expect(requested.queued).toEqual([fresh]);
    expect(await statusOf(fresh)).toBe('pending');
    expect(await statusOf(ready)).toBe('ready');
    expect(
      (await request('link-previews', 'POST', { workspaceId, urls: Array(21).fill(fresh) })).status,
    ).toBe(400);
  });

  it('queues nothing while link previews are off', async () => {
    const { env } = await import('../env');
    env.LINK_PREVIEWS = false;
    try {
      await createTask(doc(link('https://off.example/')));
      expect(await statusOf('https://off.example/')).toBeUndefined();
      expect(
        (await request('link-previews/refresh', 'POST', { workspaceId, url: 'https://x.example/' }))
          .status,
      ).toBe(503);
      expect(
        (await request('link-previews', 'POST', { workspaceId, urls: ['https://x.example/'] }))
          .status,
      ).toBe(503);
    } finally {
      env.LINK_PREVIEWS = true;
    }
  });

  it('says so in compatibility, and syncs previews only to members', async () => {
    const compatibility = await ok(await request('compatibility', 'GET', undefined, null));
    expect(compatibility.linkPreviews).toBe(true);
    const { SHAPES } = await import('../routes/shapes');
    expect(SHAPES['link-previews']).toMatchObject({
      table: 'link_previews',
      where: expect.stringContaining('workspace_members'),
    });
  });

  it('resumes pending previews when the worker starts', async () => {
    const url = `${site}/article?resumed`;
    await createTask(doc(link(url)));
    const { linkPreviewPolicy } = await import('./safeFetch');
    const worker = previews.startLinkPreviewWorker({
      paused: () => false,
      fetchOptions: {
        policy: linkPreviewPolicy(true),
        resolve: async () => [{ address: '127.0.0.1', family: 4 }],
      },
    });
    try {
      await vi.waitFor(async () => expect(await statusOf(url)).not.toBe('pending'), {
        timeout: 10_000,
        interval: 100,
      });
      expect(await statusOf(url)).toBe('ready');
    } finally {
      await worker.stop();
    }
  });
});

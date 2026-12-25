import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  createMcpTokenResponseSchema,
  type McpOutput,
  mcpTools,
  STARTER_STATUSES,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import type { issueAttachmentAccess as IssueAccess } from '../attachments/access';
import { migrationsFolder } from '../db/migrations';
import type { env as Env } from '../env';

const lasting = vi.hoisted(() => ({ value: true }));
vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => lasting.value }));

const base = process.env.THROW_TEST_POSTGRES;
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const fixture = new URL('../../../../e2e/fixtures/video.mp4', import.meta.url);
const origin = 'http://localhost:3000';
const HOUR = 60 * 60 * 1000;

const toolResult = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(
      z.union([
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({ type: z.literal('image'), data: z.string(), mimeType: z.string() }),
      ]),
    ),
    structuredContent: z.unknown().optional(),
  }),
});
type Account = { id: string; token: string };
type Board = { projectId: string; taskId: string; key: string };

describe.skipIf(!base)('attachments over MCP (THR-287)', { timeout: 30_000 }, () => {
  const database = `throw_mcp_attachments_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let env: typeof Env;
  let issueAccess: typeof IssueAccess;
  let dir: string;
  let owner: Account;
  let workspaceId: string;
  let site: Board;
  let docs: Board;
  let reader: { secret: string; tokenId: string; agentId: string };
  let screenshot: Buffer;

  function request(path: string, method = 'GET', body?: unknown, as: Account | null = owner) {
    const raw = body instanceof Uint8Array;
    return app.request(`${origin}/api/${path}`, {
      method,
      headers: {
        Host: 'localhost:3000',
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': raw ? 'application/octet-stream' : 'application/json',
        Origin: origin,
        ...(as && { Authorization: `Bearer ${as.token}` }),
      },
      body: body === undefined ? undefined : raw ? Buffer.from(body) : JSON.stringify(body),
    });
  }
  async function ok(sent: Response | Promise<Response>) {
    const response = await sent;
    expect(response.ok, await response.clone().text()).toBe(true);
    return response.status === 204 ? null : ((await response.json()) as unknown);
  }
  async function board(key: string): Promise<Board> {
    const [projectId, taskId] = [randomUUID(), randomUUID()];
    await ok(
      request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key,
        name: key,
        icon: null,
        color: 'teal',
        position: 'a0',
        statuses: STARTER_STATUSES.map((status) => ({
          ...status,
          id: randomUUID(),
          position: 'a0',
          isDefault: true,
        })),
      }),
    );
    await ok(
      request('tasks', 'POST', {
        id: taskId,
        projectId,
        title: `${key} work`,
        parentId: null,
        position: 'a0',
        description: null,
        descriptionVersion: null,
      }),
    );
    return { projectId, taskId, key: `${key}-1` };
  }
  async function connect(name: string, grant: object = { agent: { name } }) {
    const made = createMcpTokenResponseSchema.parse(
      await ok(request('mcp-tokens', 'POST', { workspaceId, name, ...grant })),
    );
    const agentId = made.agents?.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))?.id;
    return { secret: made.token, tokenId: made.metadata.id, agentId: agentId ?? '' };
  }
  const setAgent = (id: string, fields: object) => ok(request(`agents/${id}`, 'PATCH', fields));

  const post = (secret: string, name: string, args: object) =>
    app.request(`${origin}/api/mcp`, {
      method: 'POST',
      headers: {
        Host: 'localhost:3000',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
  async function call(secret: string, name: string, args: object) {
    const response = await post(secret, name, args);
    expect(response.status).toBe(200);
    const text = await response.text();
    return { ...toolResult.parse(JSON.parse(text)).result, bytes: text.length };
  }
  async function read(id: string, more: object = {}, secret = reader.secret) {
    const result = await call(secret, 'get_attachment', { attachment: id, ...more });
    expect(result.isError, JSON.stringify(result.content[0])).toBeFalsy();
    const pictures = result.content.flatMap((part) =>
      part.type === 'image' ? [{ ...part, data: Buffer.from(part.data, 'base64') }] : [],
    );
    const data: McpOutput<'get_attachment'> = mcpTools.get_attachment.output.parse(
      result.structuredContent,
    );
    return { data, pictures, content: result.content, bytes: result.bytes };
  }
  /** The refusal, which must hold nothing but its message. */
  async function refusal(id: string, secret = reader.secret, more: object = {}) {
    const result = await call(secret, 'get_attachment', { attachment: id, ...more });
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.structuredContent).toBeUndefined();
    const [part] = result.content;
    return part?.type === 'text' ? part.text : '';
  }
  const task = async (secret = reader.secret, more: object = {}, key = site.key) =>
    mcpTools.get_task.output.parse(
      (await call(secret, 'get_task', { task: key, ...more })).structuredContent,
    );
  /** Follows a link as curl does, with nothing but its address. */
  const download = (url: string, headers: Record<string, string> = {}) =>
    app.request(url, { headers });

  async function attach(
    content: Uint8Array,
    fields: { name?: string; mimeType?: string; commentId?: string; taskId?: string } = {},
    upload = true,
  ) {
    const id = randomUUID();
    await ok(
      request('attachments', 'POST', {
        id,
        taskId: site.taskId,
        name: 'notes.txt',
        mimeType: 'text/plain',
        size: content.byteLength,
        ...fields,
      }),
    );
    if (upload) await ok(request(`attachments/${id}/content`, 'PUT', content));
    return id;
  }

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
    ({ env } = await import('../env'));
    dir = await mkdtemp(join(tmpdir(), 'throw-mcp-attachments-'));
    env.ATTACHMENTS_DIR = dir;
    issueAccess = (await import('../attachments/access')).issueAttachmentAccess;
    app = (await import('../app')).createApp();
    const signUp = await request(
      'auth/sign-up/email',
      'POST',
      { email: `${randomUUID()}@example.com`, name: 'Owner', password: 'password123' },
      null,
    );
    owner = {
      id: z.object({ user: z.object({ id: z.string() }) }).parse(await signUp.json()).user.id,
      token: signUp.headers.get('set-auth-token')!,
    };
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    site = await board('SITE');
    docs = await board('DOCS');
    reader = await connect('Reader');
    await setAgent(reader.agentId, { access: 'read_comment', projectIds: [site.projectId] });
    screenshot = await sharp({
      create: { width: 3000, height: 1500, channels: 3, background: 'teal' },
    })
      .png()
      .toBuffer();
  }, 60_000);
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('lists a task’s files with where each is used, in pages', async () => {
    const commentId = randomUUID();
    await sql`INSERT INTO comments (id, workspace_id, project_id, task_id, user_id, body)
      VALUES (${commentId}, ${workspaceId}, ${docs.projectId}, ${docs.taskId}, ${owner.id}, ${'[]'}::jsonb)`;
    const taskId = docs.taskId;
    const image = await attach(screenshot, { name: 'a.png', mimeType: 'image/png', taskId });
    const waiting = await attach(Buffer.from('later'), { commentId, taskId }, false);
    const removed = await attach(Buffer.from('gone'), { taskId });
    await ok(request(`attachments/${removed}`, 'DELETE'));
    const { secret } = await connect('Lister');

    const { items, nextCursor } = (await task(secret, {}, docs.key)).attachments;
    expect(nextCursor).toBeNull();
    expect(items.map(({ id }) => id).sort()).toEqual([image, waiting].sort());
    expect(items.find(({ id }) => id === image)).toMatchObject({
      commentId: null,
      name: 'a.png',
      mimeType: 'image/png',
      kind: 'image',
      size: screenshot.byteLength,
      status: 'ready',
      width: 3000,
      height: 1500,
    });
    expect(items.find(({ id }) => id === waiting)).toMatchObject({ commentId, status: 'pending' });

    const first = (await task(secret, { attachments: { limit: 1 } }, docs.key)).attachments;
    const rest = (
      await task(secret, { attachments: { limit: 1, cursor: first.nextCursor } }, docs.key)
    ).attachments;
    expect([...first.items, ...rest.items]).toEqual(items);
    expect(rest.nextCursor).toBeNull();
    expect(await refusal(waiting, secret)).toContain('still being uploaded');
  });

  it('gives any file as a link that needs nothing else and returns the same bytes', async () => {
    const content = Buffer.from('line 1\nline 2\n');
    const id = await attach(content);
    const { data, pictures } = await read(id.toUpperCase());
    expect(data).toMatchObject({
      task: { id: site.taskId, key: site.key, effectivelyTrashed: false },
      attachment: { id, name: 'notes.txt', size: content.length },
      shown: [],
    });
    expect(data.notice).toBeUndefined();
    expect(pictures).toEqual([]);
    const left = Date.parse(data.download.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(HOUR - 60_000);
    expect(left).toBeLessThanOrEqual(HOUR);

    const { url } = data.download;
    expect(url.startsWith(`${origin}/api/attachments/${id}/content?access=`)).toBe(true);
    const response = await download(url);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(content)).toBe(true);
    const part = await download(url, { Range: 'bytes=5-9' });
    expect([part.status, await part.text()]).toEqual([206, content.toString().slice(5, 10)]);

    // Neither the person's session nor the agent's token is in it.
    const ticket = new URL(url).searchParams.get('access')!;
    const payload = Buffer.from(ticket.split('.')[0]!, 'base64url').toString();
    for (const secret of [reader.secret, owner.token, owner.token.split('.')[0]!]) {
      expect(url).not.toContain(secret);
      expect(payload).not.toContain(secret);
    }
  });

  it('shows an image within the size clients take, and its original by link', async () => {
    const id = await attach(screenshot, { name: 'shot.png', mimeType: 'image/png' });
    const { data, pictures } = await read(id);
    expect(data.shown).toEqual([{ width: 1568, height: 784, atSeconds: null, sinceSeconds: null }]);
    expect(pictures).toHaveLength(1);
    expect(pictures[0]!.mimeType).toBe('image/webp');
    expect(await sharp(pictures[0]!.data).metadata()).toMatchObject({
      format: 'webp',
      width: 1568,
      height: 784,
    });
    const original = await (await download(data.download.url)).arrayBuffer();
    expect(Buffer.from(original).equals(screenshot)).toBe(true);

    // Noise is the hardest picture to make small.
    const noise = await sharp({
      create: {
        width: 2000,
        height: 2000,
        channels: 3,
        background: 'white',
        noise: { type: 'gaussian', mean: 128, sigma: 60 },
      },
    })
      .png()
      .toBuffer();
    const heavy = await read(await attach(noise, { name: 'n.png', mimeType: 'image/png' }));
    expect(heavy.pictures).toHaveLength(1);
    expect(heavy.bytes).toBeLessThan(1_000_000);
  });

  it('still gives the link when there is nothing it can show', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    const { data, pictures } = await read(
      await attach(svg, { name: 'fake.png', mimeType: 'image/png' }),
    );
    expect(pictures).toEqual([]);
    expect(data.notice).toContain('cannot show this image');
    expect((await download(data.download.url)).status).toBe(200);
  });

  it.skipIf(!ffmpeg)('shows frames of a video, and its exact bytes by link', async () => {
    const video = await readFile(fixture);
    const id = await attach(video, { name: 'bug.mp4', mimeType: 'video/mp4' });
    const { data, pictures, content, bytes } = await read(id);
    expect(data.attachment).toMatchObject({ kind: 'video', durationMs: 1000, frameRate: 12 });
    expect(data.shown.map(({ atSeconds }) => atSeconds)).toEqual([
      0.083, 0.25, 0.417, 0.583, 0.75, 0.917,
    ]);
    expect(data.notice).toBeUndefined();
    expect(pictures).toHaveLength(6);
    expect(bytes).toBeLessThan(1_000_000);
    // Each picture follows the line that says when it is.
    expect(content.slice(1, 3)).toMatchObject([
      { type: 'text', text: 'At 0.083 s:' },
      { type: 'image', mimeType: 'image/webp' },
    ]);
    const original = await (await download(data.download.url)).arrayBuffer();
    expect(Buffer.from(original).equals(video)).toBe(true);

    const chosen = await read(id, { at: [0.5, 30] });
    expect(chosen.data.shown).toEqual([
      { width: 320, height: 180, atSeconds: 0.5, sinceSeconds: 0.5 },
    ]);
    expect(chosen.data.notice).toContain('Only 1 of 2 frames');

    const still = await attach(
      await readFile(new URL('../../../../e2e/fixtures/still.webm', import.meta.url)),
      { name: 'still.webm', mimeType: 'video/webm' },
    );
    expect((await read(still, { at: [3.5] })).content[1]).toEqual({
      type: 'text',
      text: 'At 3.5 s, unchanged since 1.9 s:',
    });
    // Nothing is left beside the originals and previews.
    expect((await readdir(dir)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses moments for anything but a video', async () => {
    const id = await attach(Buffer.from('text'));
    expect(await refusal(id, reader.secret, { at: [1] })).toContain('not a video');
  });

  it('gives nothing outside the agent’s projects', async () => {
    const id = await attach(screenshot, { mimeType: 'image/png', taskId: docs.taskId });
    const hidden = await refusal(id);
    expect(hidden).toContain('Attachment not found in the projects the agent “Reader” can reach');
    // The same answer as for one that does not exist.
    expect(await refusal(randomUUID())).toBe(hidden);
    expect((await call(reader.secret, 'get_task', { task: docs.key })).isError).toBe(true);
  });

  it('gives nothing in another workspace, whatever the agent’s access', async () => {
    const id = await attach(Buffer.from('theirs'));
    const other = await request(
      'auth/sign-up/email',
      'POST',
      { email: `${randomUUID()}@example.com`, name: 'Stranger', password: 'password123' },
      null,
    );
    const stranger = {
      id: z.object({ user: z.object({ id: z.string() }) }).parse(await other.json()).user.id,
      token: other.headers.get('set-auth-token')!,
    };
    const [membership] = await sql`
      SELECT workspace_id FROM workspace_members WHERE user_id = ${stranger.id}`;
    const made = createMcpTokenResponseSchema.parse(
      await ok(
        request(
          'mcp-tokens',
          'POST',
          { workspaceId: membership!.workspace_id, name: 'Spy', agent: { name: 'Spy' } },
          stranger,
        ),
      ),
    );
    expect(await refusal(id, made.token)).toBe('Attachment not found.');
  });

  it('gives a paused agent nothing, and ends the links it had', async () => {
    const id = await attach(Buffer.from('secret'));
    const agent = await connect('Pausable');
    const { url } = (await read(id, {}, agent.secret)).data.download;
    expect((await download(url)).status).toBe(200);
    await setAgent(agent.agentId, { paused: true });
    const refused = await post(agent.secret, 'get_attachment', { attachment: id });
    expect(refused.status).toBe(403);
    expect(await refused.text()).not.toContain('access=');
    // Opening it is not the agent calling, which is what Settings shows.
    await sql`UPDATE mcp_tokens SET last_used_at = '2026-01-01' WHERE id = ${agent.tokenId}`;
    expect((await download(url)).status).toBe(404);
    const [token] = await sql`SELECT last_used_at FROM mcp_tokens WHERE id = ${agent.tokenId}`;
    expect(token!.last_used_at.getUTCMonth()).toBe(0);
    await setAgent(agent.agentId, { paused: false });
    expect((await download(url)).status).toBe(200);
  });

  it('ends an agent’s links when it loses the project or its token', async () => {
    const id = await attach(Buffer.from('secret'));
    const agent = await connect('Narrowed');
    const { url } = (await read(id, {}, agent.secret)).data.download;
    await setAgent(agent.agentId, { projectIds: [docs.projectId] });
    expect((await download(url)).status).toBe(404);
    await setAgent(agent.agentId, { projectIds: null });
    expect((await download(url)).status).toBe(200);
    await ok(request(`mcp-tokens/${agent.tokenId}`, 'DELETE'));
    expect((await download(url)).status).toBe(404);
  });

  it('follows the agent each call of a shared token acts as', async () => {
    const id = await attach(Buffer.from('shared'));
    const near = await connect('Near');
    const far = await connect('Far');
    await setAgent(far.agentId, { projectIds: [docs.projectId] });
    const shared = await connect('Harness', {
      agentScope: 'selected',
      allowedAgentIds: [near.agentId, far.agentId],
      agent: null,
    });
    expect(await refusal(id, shared.secret, { asAgent: 'Far' })).toContain('not found');
    const { url } = (await read(id, { asAgent: 'Near' }, shared.secret)).data.download;
    expect((await download(url)).status).toBe(200);
    await setAgent(near.agentId, { paused: true });
    expect(await refusal(id, shared.secret, { asAgent: 'Near' })).toContain('is paused');
    expect((await download(url)).status).toBe(404);
  });

  it('refuses a link that expired, was changed or is used for another file', async () => {
    const id = await attach(Buffer.from('mine'));
    const other = await attach(Buffer.from('other'));
    const { url } = (await read(id)).data.download;
    const ticket = new URL(url).searchParams.get('access')!;
    const [payload, signature] = ticket.split('.');
    const agent = { tokenId: reader.tokenId, agentId: reader.agentId };
    const content = (file: string, access: string) =>
      `${origin}/api/attachments/${file}/content?access=${access}`;
    const forged = Buffer.from(
      JSON.stringify({ userId: owner.id, id: other, expires: Date.now() + HOUR }),
    ).toString('base64url');
    for (const bad of [
      content(id, issueAccess(owner.id, id, Date.now() - HOUR, agent)),
      content(id, `${payload}.${signature!.slice(0, -2)}AA`),
      content(other, ticket),
      content(other, `${forged}.${signature}`),
      content(id, ''),
    ]) {
      const response = await download(bad);
      expect(response.status, bad).toBe(401);
      expect(await response.json()).toEqual({ error: 'This link has expired' });
    }
  });

  it('gives nothing of a removed file, and ends its links', async () => {
    const id = await attach(Buffer.from('oops'));
    const { url } = (await read(id)).data.download;
    await ok(request(`attachments/${id}`, 'DELETE'));
    expect(await refusal(id)).toContain('Attachment not found');
    expect((await download(url)).status).toBe(404);
    expect((await task()).attachments.items.map((item) => item.id)).not.toContain(id);
  });

  it('reads a task’s files in the trash as it reads the task, until it is purged', async () => {
    const trash = await board('TRASH');
    const agent = await connect('Trash reader');
    const id = await attach(Buffer.from('kept'), { taskId: trash.taskId });
    await sql`UPDATE tasks SET deleted_at = now() WHERE id = ${trash.taskId}`;
    expect((await task(agent.secret, {}, trash.key)).attachments.items).toHaveLength(1);
    const { data } = await read(id, {}, agent.secret);
    expect(data.task.effectivelyTrashed).toBe(true);
    expect((await download(data.download.url)).status).toBe(200);
    await sql`DELETE FROM tasks WHERE id = ${trash.taskId}`;
    expect(await refusal(id, agent.secret)).toBe('Attachment not found.');
    expect((await download(data.download.url)).status).toBe(404);
  });

  it('answers get_task without the volume, and says when a file is away', async () => {
    const id = await attach(Buffer.from('elsewhere'));
    env.ATTACHMENTS_DIR = join(dir, 'not-mounted');
    lasting.value = false;
    try {
      expect((await task()).attachments.items.map((item) => item.id)).toContain(id);
      expect(await refusal(id)).toContain('does not have this file now');
    } finally {
      env.ATTACHMENTS_DIR = dir;
      lasting.value = true;
    }
  });
});

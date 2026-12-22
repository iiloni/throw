import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { API_PROTOCOL_HEADER, isCustomProjectIcon, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });

function crc32(bytes: Buffer) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A real PNG of one color, `width` by `height`. */
function png(width: number, height: number, shade = 0) {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, shade)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(new Array(height).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

describe.skipIf(!testPostgres)('project icons against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_icons_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let stranger: { id: string; token: string };
  let workspaceId: string;

  function request(path: string, method = 'GET', payload?: unknown, as = owner) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${as.token}`,
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
  }
  async function ok(response: Response, status = 200) {
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json() as Promise<{ txid: number | null }>;
  }
  async function signUp(name: string) {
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
  async function newProject(key: string, icon: string | null = null) {
    const id = uuidv7();
    const response = await request('projects', 'POST', {
      id,
      workspaceId,
      key,
      name: key,
      color: 'teal',
      icon,
      position: 'a0',
      statuses: STARTER_STATUSES.map((starter) => ({
        ...starter,
        id: uuidv7(),
        position: 'a0',
        isDefault: true,
      })),
    });
    return { id, response };
  }
  const upload = (projectId: string, image: Buffer, as = owner) =>
    request(`projects/${projectId}/icon`, 'PUT', { data: image.toString('base64') }, as);
  const projectIcon = async (id: string) =>
    (await sql`SELECT icon FROM projects WHERE id = ${id}`)[0]?.icon as string | null | undefined;
  const stored = (id: string) =>
    sql`SELECT hash, content_type, data, workspace_id FROM project_icons WHERE project_id = ${id}`;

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
    owner = await signUp('Owner');
    stranger = await signUp('Stranger');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('stores an upload, names it on the project and replays without a change', async () => {
    const { id, response } = await newProject('UP');
    await ok(response, 201);
    const image = png(256, 256);
    const first = await ok(await upload(id, image));
    expect(first.txid).toEqual(expect.any(Number));
    const icon = await projectIcon(id);
    expect(isCustomProjectIcon(icon)).toBe(true);
    const [row] = await stored(id);
    expect(icon).toBe(`custom:${row!.hash}`);
    expect(row).toMatchObject({ content_type: 'image/png', workspace_id: workspaceId });
    expect(Buffer.from(row!.data, 'base64').equals(image)).toBe(true);

    expect(await ok(await upload(id, image))).toEqual({ txid: null });
    const history =
      await sql`SELECT kind FROM structure_activity WHERE entity_id = ${id} ORDER BY id`;
    expect(history.map((entry) => entry.kind)).toEqual(['created', 'updated']);
  });

  it('replaces the image in place, and a bundled icon or none removes it', async () => {
    const { id, response } = await newProject('RE');
    await ok(response, 201);
    await ok(await upload(id, png(64, 64, 10)));
    const before = (await stored(id))[0]!.hash;
    await ok(await upload(id, png(64, 64, 200)));
    const rows = await stored(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.hash).not.toBe(before);
    expect(await projectIcon(id)).toBe(`custom:${rows[0]!.hash}`);

    await ok(await request(`projects/${id}`, 'PATCH', { icon: 'house' }));
    expect(await stored(id)).toHaveLength(0);
    expect(await projectIcon(id)).toBe('house');

    await ok(await upload(id, png(64, 64)));
    await ok(await request(`projects/${id}`, 'PATCH', { icon: null }));
    expect(await stored(id)).toHaveLength(0);
    expect(await projectIcon(id)).toBeNull();
  });

  it('keeps the image through other edits and the trash, and drops it on purge', async () => {
    const { id, response } = await newProject('PU');
    await ok(response, 201);
    await ok(await upload(id, png(32, 32)));
    const icon = await projectIcon(id);
    await ok(await request(`projects/${id}`, 'PATCH', { name: 'Renamed', color: 'red' }));
    await ok(await request(`projects/${id}`, 'PATCH', { icon }));
    await ok(await request(`projects/${id}`, 'PATCH', { trashed: true }));
    expect(await stored(id)).toHaveLength(1);
    // A project in the trash takes no new image.
    expect((await upload(id, png(48, 48))).status).toBe(404);
    await ok(await request(`projects/${id}`, 'DELETE'));
    expect(await stored(id)).toHaveLength(0);
  });

  it('refuses a custom reference the server did not store', async () => {
    const forged = `custom:${'0'.repeat(32)}`;
    const created = await newProject('FO', forged);
    expect(created.response.status).toBe(400);

    const { id, response } = await newProject('FX');
    await ok(response, 201);
    expect((await request(`projects/${id}`, 'PATCH', { icon: forged })).status).toBe(400);
    await ok(await upload(id, png(32, 32)));
    const other = await newProject('FY');
    await ok(other.response, 201);
    // Another project's image cannot be borrowed by naming its hash.
    const borrowed = await projectIcon(id);
    expect((await request(`projects/${other.id}`, 'PATCH', { icon: borrowed })).status).toBe(400);
    expect(await stored(other.id)).toHaveLength(0);
  });

  it('checks the bytes, not what the request says they are', async () => {
    const { id, response } = await newProject('BY');
    await ok(response, 201);
    const refuse = async (data: string, message: RegExp) => {
      const answer = await request(`projects/${id}/icon`, 'PUT', { data });
      expect(answer.status).toBe(400);
      expect(await answer.text()).toMatch(message);
    };
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>');
    await refuse(svg.toString('base64'), /PNG or WebP/);
    await refuse(png(64, 32).toString('base64'), /square/);
    await refuse(png(8, 8).toString('base64'), /16 to 512/);
    await refuse(png(600, 600).toString('base64'), /16 to 512/);
    // Not base64 at all.
    expect((await request(`projects/${id}/icon`, 'PUT', { data: '<svg/>' })).status).toBe(400);
    expect(await stored(id)).toHaveLength(0);
    expect(await projectIcon(id)).toBeNull();
  });

  it('keeps other workspaces out', async () => {
    const { id, response } = await newProject('IS');
    await ok(response, 201);
    expect((await upload(id, png(32, 32), stranger)).status).toBe(404);
    expect(await stored(id)).toHaveLength(0);
    expect((await upload(uuidv7(), png(32, 32))).status).toBe(404);
  });

  it('goes with its workspace', async () => {
    const { id, response } = await newProject('WS');
    await ok(response, 201);
    await ok(await upload(id, png(32, 32)));
    await sql`DELETE FROM workspaces WHERE id = ${workspaceId}`;
    expect(await stored(id)).toHaveLength(0);
  });
});

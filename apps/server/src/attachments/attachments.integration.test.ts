import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, attachmentLimitsSchema, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';
import type { env as Env } from '../env';

const lasting = vi.hoisted(() => ({ value: true }));
vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => lasting.value }));

const base = process.env.THROW_TEST_POSTGRES;
type Account = { id: string; token: string };
type Row = Record<string, unknown>;

describe.skipIf(!base)('attachments against Postgres', () => {
  const database = `throw_attachments_${randomUUID().replaceAll('-', '')}`;
  const projectId = randomUUID();
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let env: typeof Env;
  let sweep: () => Promise<void>;
  let dir: string;
  let owner: Account;
  let member: Account;
  let outsider: Account;
  let workspaceId: string;
  let defaults: Partial<typeof Env>;

  function request(path: string, method = 'GET', body?: unknown, as: Account | null = owner) {
    const raw = body instanceof Uint8Array;
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': raw ? 'application/octet-stream' : 'application/json',
        Origin: 'http://localhost:3000',
        ...(as && { Authorization: `Bearer ${as.token}` }),
      },
      body: body === undefined ? undefined : raw ? Buffer.from(body) : JSON.stringify(body),
    });
  }
  const answer = async (response: Response | Promise<Response>) => {
    const { status } = await response;
    return { status, body: (await (await response).json()) as Row };
  };

  async function account(name: string): Promise<Account> {
    const response = await request(
      'auth/sign-up/email',
      'POST',
      { email: `${randomUUID()}@example.com`, name, password: 'password123' },
      null,
    );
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
      title: 'With files',
      parentId: null,
      position: 'a0',
      description: null,
      descriptionVersion: null,
    });
    expect(response.status).toBe(201);
    return id;
  }

  /** A comment, written straight to the database: its routes are not what is tested. */
  async function comment(taskId: string, author: Account) {
    const id = randomUUID();
    await sql`INSERT INTO comments (id, workspace_id, project_id, task_id, user_id, body)
      VALUES (${id}, ${workspaceId}, ${projectId}, ${taskId}, ${author.id}, ${'[]'}::jsonb)`;
    return id;
  }

  const bytes = Buffer.from('some bytes');
  const announce = (
    taskId: string,
    fields: Partial<{
      id: string;
      commentId: string;
      name: string;
      mimeType: string;
      size: number;
    }> = {},
    as = owner,
  ) => {
    const body = {
      id: randomUUID(),
      taskId,
      name: 'file.bin',
      mimeType: 'application/octet-stream',
      size: bytes.length,
      ...fields,
    };
    return { id: body.id, sent: answer(request('attachments', 'POST', body, as)) };
  };
  const put = (id: string, content: Uint8Array = bytes, as = owner) =>
    answer(request(`attachments/${id}/content`, 'PUT', content, as));

  async function attach(taskId: string, fields: Parameters<typeof announce>[1] = {}, as = owner) {
    const { id, sent } = announce(taskId, fields, as);
    expect((await sent).status).toBe(201);
    expect(await put(id, undefined, as)).toMatchObject({ status: 200, body: { state: 'ready' } });
    return id;
  }

  async function link(id: string, as = owner) {
    const { body } = await answer(request('attachments/access', 'POST', { ids: [id] }, as));
    return (body.links as { path: string }[])[0]?.path ?? null;
  }
  /** Follows a link as an `<img>` does, with no session or protocol header. */
  const open = (path: string, headers: Record<string, string> = {}) =>
    app.request(`http://localhost:3000${path}`, { headers });

  const row = async (id: string) =>
    (await sql<Row[]>`SELECT * FROM attachments WHERE id = ${id}`)[0];
  const files = async () => (await readdir(dir)).filter((name) => name !== '.removed').sort();
  const setAside = async () => (await readdir(join(dir, '.removed')).catch(() => [])).sort();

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
    defaults = { ...env };
    app = (await import('../app')).createApp();
    sweep = (await import('./cleanup')).sweepAttachments;
    owner = await account('Owner');
    member = await account('Member');
    outsider = await account('Outsider');
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    const response = await request('projects', 'POST', {
      id: projectId,
      workspaceId,
      key: 'AT',
      name: 'Attachments',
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

  beforeEach(async () => {
    lasting.value = true;
    Object.assign(env, defaults);
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = await mkdtemp(join(tmpdir(), 'throw-attachments-'));
    env.ATTACHMENTS_DIR = dir;
    await sql`TRUNCATE attachments`;
    await sql`INSERT INTO workspace_members (workspace_id, user_id, role)
      VALUES (${workspaceId}, ${member.id}, 'member') ON CONFLICT DO NOTHING`;
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('takes a file in two steps and serves the same bytes', async () => {
    const taskId = await task();
    const { id, sent } = announce(taskId, { name: 'notes.txt', mimeType: 'text/plain' });
    expect(await sent).toEqual({
      status: 201,
      body: { txid: expect.any(Number), state: 'pending' },
    });
    expect(await link(id)).toBeNull();

    expect(await put(id)).toEqual({
      status: 200,
      body: { txid: expect.any(Number), state: 'ready' },
    });
    expect(await row(id)).toMatchObject({
      workspace_id: workspaceId,
      project_id: projectId,
      task_id: taskId,
      comment_id: null,
      user_id: owner.id,
      kind: 'file',
      status: 'ready',
      has_preview: false,
    });
    const path = (await link(id))!;
    const response = await open(path);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    const part = await open(path, { range: 'bytes=0-3' });
    expect([part.status, await part.text()]).toEqual([206, 'some']);
    expect((await open(`${path}&preview=true`)).status).toBe(404);
    expect(await files()).toEqual([id]);
  });

  it('makes an image’s preview, and makes it again when it is lost', async () => {
    const image = await sharp({
      create: { width: 1000, height: 500, channels: 3, background: 'teal' },
    })
      .png()
      .toBuffer();
    const { id, sent } = announce(await task(), { mimeType: 'image/png', size: image.length });
    await sent;
    await put(id, image);
    expect(await row(id)).toMatchObject({ width: 1000, height: 500, has_preview: true });
    const path = `${await link(id)}&preview=true`;
    await rm(join(dir, `${id}.webp`));
    const responses = await Promise.all([open(path), open(path)]);
    for (const response of responses) {
      expect(response.headers.get('content-type')).toBe('image/webp');
      expect(await sharp(await response.arrayBuffer()).metadata()).toMatchObject({ width: 720 });
    }
    expect(await files()).toEqual([id, `${id}.webp`]);
  });

  it('tries a preview again after its file was away for a moment', async () => {
    const image = await sharp({ create: { width: 9, height: 9, channels: 3, background: 'teal' } })
      .png()
      .toBuffer();
    const { id, sent } = announce(await task(), { mimeType: 'image/png', size: image.length });
    await sent;
    await put(id, image);
    const path = `${await link(id)}&preview=true`;
    await rm(join(dir, `${id}.webp`));
    await rename(join(dir, id), join(dir, 'elsewhere'));
    expect((await open(path)).status).toBe(404);
    await rename(join(dir, 'elsewhere'), join(dir, id));
    expect((await open(path)).status).toBe(200);
  });

  it('reads a refused upload to its end, whoever sent it and however far it got', async () => {
    const pending = announce(await task(), { size: 1500 });
    await pending.sent;
    for (const [headers, status, id = randomUUID()] of [
      [{ [API_PROTOCOL_HEADER]: '1' }, 401],
      [{ [API_PROTOCOL_HEADER]: '999' }, 426],
      [{ [API_PROTOCOL_HEADER]: '1', Authorization: `Bearer ${owner.token}` }, 404],
      // Too long, which shows in its second of five parts.
      [{ [API_PROTOCOL_HEADER]: '1', Authorization: `Bearer ${owner.token}` }, 400, pending.id],
    ] as [Record<string, string>, number, string?][]) {
      let left = 5;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (left === 0) return controller.close();
            left -= 1;
            controller.enqueue(new Uint8Array(1024));
          },
        },
        { highWaterMark: 0 },
      );
      const response = await app.request(`http://localhost:3000/api/attachments/${id}/content`, {
        method: 'PUT',
        headers,
        body,
        duplex: 'half',
      } as RequestInit);
      expect([response.status, left]).toEqual([status, 0]);
    }
  });

  it('never serves a page, whatever an upload says it is', async () => {
    const taskId = await task();
    const page = Buffer.from('<!doctype html><script>alert(1)</script>');
    for (const [mimeType, served] of [
      ['text/html', 'application/octet-stream'],
      ['image/svg+xml', 'application/octet-stream'],
      // Declared as an image, it stays one: the browser may not look for anything else.
      ['image/png', 'image/png'],
    ] as const) {
      const { id, sent } = announce(taskId, { mimeType, size: page.length });
      await sent;
      await put(id, page);
      const response = await open((await link(id))!);
      expect(response.headers.get('content-type')).toBe(served);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain('sandbox');
      await response.body?.cancel();
    }
  });

  it('changes nothing when a request is repeated after a lost answer', async () => {
    const taskId = await task();
    const fields = { id: randomUUID() };
    expect((await announce(taskId, fields).sent).status).toBe(201);
    expect(await announce(taskId, fields).sent).toEqual({
      status: 200,
      body: { txid: null, state: 'pending' },
    });
    await put(fields.id);
    const before = await stat(join(dir, fields.id));
    expect(await put(fields.id, Buffer.from('OTHER BYTE'))).toEqual({
      status: 200,
      body: { txid: null, state: 'ready' },
    });
    expect((await stat(join(dir, fields.id))).mtimeMs).toBe(before.mtimeMs);
    expect(await readFile(join(dir, fields.id))).toEqual(bytes);

    const remove = () => answer(request(`attachments/${fields.id}`, 'DELETE'));
    expect(await remove()).toEqual({ status: 200, body: { txid: expect.any(Number) } });
    expect(await remove()).toEqual({ status: 200, body: { txid: null } });
    // Neither step of a replayed upload brings it back.
    expect((await announce(taskId, fields).sent).body).toEqual({ txid: null, state: 'removed' });
    expect((await put(fields.id)).body).toEqual({ txid: null, state: 'removed' });
    expect(await files()).toEqual([]);
    expect((await answer(request(`attachments/${randomUUID()}`, 'DELETE'))).body.txid).toBeNull();
  });

  it('keeps one whole file when the same upload arrives several times at once', async () => {
    const { id, sent } = announce(await task());
    await sent;
    const results = await Promise.all([put(id), put(id), put(id)]);
    expect(results.map(({ body }) => body.state)).toEqual(['ready', 'ready', 'ready']);
    expect(results.filter(({ body }) => body.txid !== null)).toHaveLength(1);
    expect(await files()).toEqual([id]);
  });

  it('gives no reason to drop a file whose request was cut off on its way', async () => {
    const cut = await app.request('http://localhost:3000/api/attachments', {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Authorization: `Bearer ${owner.token}`,
      },
      body: '{"id":"0199',
    });
    expect([cut.status, await cut.text()]).toEqual([400, 'Malformed JSON in request body']);

    const { id, sent } = announce(await task());
    await sent;
    const away = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        away.abort();
        controller.error(new Error('gone'));
      },
    });
    const response = await app.request(
      new Request(`http://localhost:3000/api/attachments/${id}/content`, {
        method: 'PUT',
        headers: { [API_PROTOCOL_HEADER]: '1', Authorization: `Bearer ${owner.token}` },
        body,
        duplex: 'half',
        signal: away.signal,
      } as RequestInit),
    );
    expect([response.status, await response.text()]).toEqual([400, 'The upload was interrupted']);
    expect(await files()).toEqual([]);
    expect((await put(id)).body.state).toBe('ready');
  });

  it('refuses an id that belongs to another file', async () => {
    const taskId = await task();
    const { id, sent } = announce(taskId);
    await sent;
    expect((await announce(taskId, { id, size: 3 }).sent).status).toBe(409);
    expect((await announce(taskId, { id }, member).sent).status).toBe(409);
  });

  it('is closed to people outside the workspace, for every request', async () => {
    const taskId = await task();
    const id = await attach(taskId);
    expect((await announce(taskId, {}, outsider).sent).status).toBe(404);
    expect((await put(id, bytes, outsider)).status).toBe(404);
    expect(await link(id, outsider)).toBeNull();
    expect((await request(`attachments/${id}`, 'PATCH', { name: 'x' }, outsider)).status).toBe(404);
    expect(
      (await answer(request(`attachments/${id}`, 'DELETE', undefined, outsider))).body.txid,
    ).toBeNull();
    expect((await request(`attachments/${id}/restore`, 'POST', undefined, outsider)).status).toBe(
      404,
    );
    expect(
      (await request(`attachments/limits?workspaceId=${workspaceId}`, 'GET', undefined, outsider))
        .status,
    ).toBe(404);
    expect((await request('attachments/access', 'POST', { ids: [id] }, null)).status).toBe(401);
    expect((await open(`/api/attachments/${id}/content`)).status).toBe(401);
    expect(await row(id)).toMatchObject({ name: 'file.bin', deleted_at: null });
  });

  it('ends a member’s access when they leave, links they hold included', async () => {
    const taskId = await task();
    const id = await attach(taskId);
    const { id: theirs, sent } = announce(taskId, {}, member);
    await sent;
    const path = (await link(id, member))!;
    expect((await open(path)).status).toBe(200);
    await sql`DELETE FROM workspace_members WHERE user_id = ${member.id} AND workspace_id = ${workspaceId}`;
    expect((await open(path)).status).toBe(404);
    expect(await link(id, member)).toBeNull();
    expect((await put(theirs, bytes, member)).status).toBe(404);
    expect(await files()).toEqual([id]);
  });

  it('opens only the file a link was made for', async () => {
    const taskId = await task();
    const [first, second] = [await attach(taskId), await attach(taskId)];
    const path = (await link(first))!;
    expect((await open(path.replace(first, second))).status).toBe(401);
  });

  it('lets only the uploader send the bytes', async () => {
    const { id, sent } = announce(await task());
    await sent;
    expect((await put(id, bytes, member)).status).toBe(403);
    expect(await row(id)).toMatchObject({ status: 'pending' });
  });

  it('leaves a comment’s files to its author, and a task’s to every member', async () => {
    const taskId = await task();
    const commentId = await comment(taskId, owner);
    expect((await announce(taskId, { commentId }, member).sent).status).toBe(403);
    expect((await announce(await task(), { commentId }).sent).status).toBe(404);
    const id = await attach(taskId, { commentId });
    for (const [path, method] of [
      [`attachments/${id}`, 'PATCH'],
      [`attachments/${id}`, 'DELETE'],
      [`attachments/${id}/restore`, 'POST'],
    ] as const)
      expect((await request(path, method, { name: 'x' }, member)).status, method).toBe(403);
    expect(await link(id, member)).not.toBeNull();

    const shared = await attach(taskId);
    const renamed = () =>
      answer(request(`attachments/${shared}`, 'PATCH', { name: 'b.txt' }, member));
    const { txid } = (await renamed()).body;
    expect(txid).toEqual(expect.any(Number));
    expect((await renamed()).body).toEqual({ txid: null, appliedTxid: txid });
    expect((await request(`attachments/${shared}`, 'DELETE', undefined, member)).status).toBe(200);
  });

  it('refuses what is over a limit, before and after the bytes', async () => {
    const taskId = await task();
    env.ATTACHMENT_MAX_MB = 1;
    env.ATTACHMENT_TYPES = ['image/*'];
    const refused = async (fields: Parameters<typeof announce>[1]) => {
      const { status, body } = await announce(taskId, fields).sent;
      return [status, body.code];
    };
    const png = { mimeType: 'image/png' };
    expect(await refused({ ...png, size: 1024 * 1024 + 1 })).toEqual([413, 'TOO_LARGE']);
    expect(await refused({})).toEqual([415, 'TYPE_REFUSED']);
    const { id, sent } = announce(taskId, png);
    expect((await sent).status).toBe(201);
    for (const content of ['short', 'much longer than that'])
      expect(await put(id, Buffer.from(content))).toMatchObject({
        status: 400,
        body: { code: 'SIZE_MISMATCH' },
      });
    expect(await files()).toEqual([]);
    // The right bytes still can follow.
    expect((await put(id)).body.state).toBe('ready');
    // A replay is answered whatever the limits have become.
    env.ATTACHMENT_TYPES = ['video/*'];
    expect((await announce(taskId, { ...png, id }).sent).status).toBe(200);
  });

  it('gives a workspace’s last room to one of two files at once', async () => {
    const taskId = await task();
    env.ATTACHMENT_QUOTA_MB = 1;
    const size = 700 * 1024;
    const [first, second] = [announce(taskId, { size }), announce(taskId, { size })];
    const results = [await first.sent, await second.sent];
    expect(results.map(({ status }) => status).sort()).toEqual([201, 413]);
    expect(results.find(({ status }) => status === 413)?.body.code).toBe('QUOTA_FULL');

    // Removing one makes room, and undoing that needs room again.
    const kept = results[0]!.status === 201 ? first.id : second.id;
    await request(`attachments/${kept}`, 'DELETE');
    const limits = await request(`attachments/limits?workspaceId=${workspaceId}`);
    expect(attachmentLimitsSchema.parse(await limits.json())).toMatchObject({
      available: true,
      quotaBytes: 1024 * 1024,
      usedBytes: 0,
    });
    expect((await announce(taskId, { size }).sent).status).toBe(201);
    expect(await answer(request(`attachments/${kept}/restore`, 'POST'))).toMatchObject({
      status: 413,
      body: { code: 'QUOTA_FULL' },
    });
  });

  it('undoes a removal while the file is still here', async () => {
    const id = await attach(await task());
    const path = (await link(id))!;
    await request(`attachments/${id}`, 'DELETE');
    expect((await open(path)).status).toBe(404);
    expect(await setAside()).toEqual([id]);
    const restore = () => answer(request(`attachments/${id}/restore`, 'POST'));
    expect((await restore()).body).toEqual({ txid: expect.any(Number), state: 'ready' });
    expect((await restore()).body).toEqual({ txid: null, state: 'ready' });
    expect(await (await open(path)).text()).toBe('some bytes');
    await request(`attachments/${id}`, 'DELETE');
    // Not gone while the volume is away, which only its operator can end.
    lasting.value = false;
    expect(await restore()).toMatchObject({ status: 503, body: { code: 'NO_STORAGE' } });
    lasting.value = true;
    expect(await setAside()).toEqual([id]);
    await rm(join(dir, '.removed', id));
    expect((await restore()).status).toBe(410);
  });

  it('sweeps the files of what is gone and nothing in use', async () => {
    const [keptTask, purgedTask] = [await task(), await task()];
    const commentId = await comment(keptTask, owner);
    const kept = await attach(keptTask);
    const inComment = await attach(keptTask, { commentId });
    const inTask = await attach(purgedTask);
    await sql`DELETE FROM comments WHERE id = ${commentId}`;
    await sql`DELETE FROM tasks WHERE id = ${purgedTask}`;
    // Announced long ago and never sent, and one still on its way from an offline phone.
    const [abandoned, waiting] = [announce(keptTask), announce(keptTask)];
    await Promise.all([abandoned.sent, waiting.sent]);
    await sql`UPDATE attachments SET created_at = now() - interval '31 days' WHERE id IN (${abandoned.id}, ${kept})`;
    await sweep();
    expect(await files()).toEqual([kept]);
    expect(await setAside()).toEqual([inComment, inTask].sort());
    expect((await sql`SELECT id FROM attachments`).map(({ id }) => id).sort()).toEqual(
      [kept, waiting.id].sort(),
    );
  });

  it('sweeps a deleted workspace’s files', async () => {
    const [workspace, project, status, taskId, id] = Array.from({ length: 5 }, () => randomUUID());
    await sql`INSERT INTO workspaces (id, name, position) VALUES (${workspace!}, 'Other', 'a1')`;
    await sql`INSERT INTO workspace_members (workspace_id, user_id, role)
      VALUES (${workspace!}, ${owner.id}, 'owner')`;
    await sql`INSERT INTO projects (id, workspace_id, name, key, color, position)
      VALUES (${project!}, ${workspace!}, 'Other', 'OT', 'teal', 'a0')`;
    await sql`INSERT INTO statuses (id, workspace_id, project_id, name, category, position, is_default)
      VALUES (${status!}, ${workspace!}, ${project!}, 'Next', 'active', 'a0', true)`;
    await sql`INSERT INTO tasks (id, workspace_id, project_id, status_id, number, title, position, priority)
      VALUES (${taskId!}, ${workspace!}, ${project!}, ${status!}, 1, 'Other', 'a0', 1)`;
    await attach(taskId!, { id: id! });
    await sql`DELETE FROM workspaces WHERE id = ${workspace!}`;
    await sweep();
    expect([await files(), await setAside()]).toEqual([[], [id]]);
  });

  it('leaves nothing of an upload whose task went meanwhile', async () => {
    const taskId = await task();
    const { id, sent } = announce(taskId);
    await sent;
    const { findUpload, uploadAttachment } = await import('./writes');
    const found = await findUpload(owner.id, id);
    if (typeof found === 'string') throw new Error(found);
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await sql`DELETE FROM tasks WHERE id = ${taskId}`;
        controller.enqueue(bytes);
        controller.close();
      },
    });
    expect(await uploadAttachment(found, owner.id, slow)).toBe('not-found');
    expect(await files()).toEqual([]);
  });

  it('takes nothing while files would not last, and says so', async () => {
    const taskId = await task();
    const { id, sent } = announce(taskId);
    await sent;
    lasting.value = false;
    const compatibility = await answer(request('compatibility', 'GET', undefined, null));
    expect(compatibility.body.attachments).toBe(false);
    expect(await announce(taskId).sent).toMatchObject({
      status: 503,
      body: { code: 'NO_STORAGE' },
    });
    expect(await put(id)).toMatchObject({ status: 503, body: { code: 'NO_STORAGE' } });
    expect(await files()).toEqual([]);
    lasting.value = true;
    expect((await put(id)).body.state).toBe('ready');
  });
});

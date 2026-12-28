import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AppType } from '../app';
import { connect } from '../db/connect';
import { migrationsFolder } from '../db/migrations';
import { workspaces } from '../db/schema';

vi.mock('../lib/lastingDir', () => ({ isLastingDir: async () => true }));

const base = process.env.THROW_TEST_POSTGRES;

type Write = [method: string, path: string, body: string];
/** Asks how many rows have the change, once it was sent. */
type Saved = () => Promise<{ count: number }[]>;

// A query that was lost must not look like one that found nothing. The server would answer that a task
// or a file is not there, and a device drops the change it refuses with that (`classifyWriteError`).
describe.skipIf(!base)('a write, when all connections are reset before one of its queries', () => {
  const name = `throw_lost_queries_${randomUUID().replaceAll('-', '')}`;
  const open = new Set<Socket>();
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let files = '';
  let token = '';
  let workspaceId = '';
  const projectId = uuidv7();
  /** How many more queries go out before the reset. There is none to come while it is null. */
  let left: number | null = null;

  /** Goes on where the `postgres` package still takes them for open, and gives them queries. */
  const reset = () =>
    new Promise<void>((resolve) => {
      const all = [...open].filter((socket) => !socket.destroyed);
      all.at(-1)!.once('error', () => resolve());
      const lost = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      for (const socket of all) socket.destroy(lost);
    });
  async function beforeQuery() {
    if (left === null || left-- > 0) return;
    left = null;
    // Others ask a moment later, on each connection. As one was opened again for them, the package
    // answered what it had been given before with nothing.
    setTimeout(() => {
      for (let each = 0; each < 10; each++) sql`SELECT 1`.catch(() => {});
    }, 50);
    await reset();
  }
  /** What Drizzle uses of a client or a transaction, with a stop before each query. */
  const stopping = <Client extends postgres.Sql | postgres.TransactionSql>(client: Client) => {
    const unsafe = (...args: Parameters<postgres.Sql['unsafe']>) => ({
      // biome-ignore lint/suspicious/noThenProperty: it stands in for the package's own query.
      then: (...on: Parameters<Promise<unknown>['then']>) =>
        beforeQuery()
          .then(() => client.unsafe(...args))
          .then(...on),
      values: () => beforeQuery().then(() => client.unsafe(...args).values()),
    });
    const begin = (run: (tx: unknown) => unknown) =>
      beforeQuery().then(() => (client as postgres.Sql).begin((tx) => run(stopping(tx))));
    return { unsafe, begin, options: (client as postgres.Sql).options } as unknown as Client;
  };

  const request = (method: string, path: string, body: string) =>
    app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      ...(body && { body }),
    });
  const taken = async (method: string, path: string, body: string) => {
    const response = await request(method, path, body);
    expect(response.ok, `${method} ${path}: ${await response.clone().text()}`).toBe(true);
    return response;
  };

  beforeAll(async () => {
    const connectSocket = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args) {
      open.add(this);
      this.once('close', () => open.delete(this));
      return Reflect.apply(connectSocket, this, args) as Socket;
    });
    control = connect(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    // Its connection is not one of the server's.
    open.clear();
    files = await mkdtemp(join(tmpdir(), 'throw-lost-queries-'));
    const url = new URL(base!);
    url.pathname = name;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    vi.stubEnv('AUTH_RATE_LIMIT', 'false');
    vi.stubEnv('LINK_PREVIEWS', 'false');
    vi.stubEnv('ATTACHMENTS_DIR', files);
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    const { session } = client.db as unknown as { session: { client: postgres.Sql } };
    session.client = stopping(session.client);
    app = (await import('../app')).createApp();
    const account = { name: 'Ada', email: 'ada@example.com', password: 'made-up-password' };
    const signedUp = await taken('POST', 'auth/sign-up/email', JSON.stringify(account));
    token = signedUp.headers.get('set-auth-token')!;
    [{ id: workspaceId }] = (await sql`SELECT id FROM workspaces`) as unknown as [{ id: string }];
    const statuses = STARTER_STATUSES.map((status) => ({
      ...status,
      id: uuidv7(),
      position: 'a0',
      isDefault: true,
    }));
    await post('projects', {
      id: projectId,
      workspaceId,
      key: 'LOST',
      name: 'Made up',
      color: 'teal',
      icon: null,
      position: 'a0',
      statuses,
    });
    // Each 500 is logged with where it came from.
    vi.spyOn(console, 'error').mockImplementation(() => {});
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    await sql?.end({ timeout: 5 });
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
    if (files) await rm(files, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  const post = async (path: string, body: object) => {
    await taken('POST', path, JSON.stringify(body));
    return body;
  };
  const text = (words: string) => [{ type: 'paragraph', content: [{ type: 'text', text: words }] }];
  const task = () => ({
    id: uuidv7(),
    projectId,
    title: 'Made up',
    description: null,
    descriptionVersion: null,
    position: 'a0',
    parentId: null,
  });
  const addTask = async () => {
    const added = task();
    await post('tasks', added);
    return added.id;
  };
  const comment = (taskId: string) => ({ id: uuidv7(), taskId, body: text('One') });
  const file = (taskId: string) => ({
    id: uuidv7(),
    taskId,
    name: 'a.txt',
    mimeType: 'text/plain',
    size: 4,
  });
  const addFile = async (content: boolean) => {
    const added = file(await addTask());
    await post('attachments', added);
    if (content) await taken('PUT', `attachments/${added.id}/content`, 'text');
    return added.id;
  };
  const reminder = {
    kind: 'time',
    startsAt: '2090-05-01T09:00',
    timeZone: null,
    recurrence: null,
    snoozedUntil: null,
  };

  it.each<[string, () => Promise<[Write, Saved]>]>([
    [
      'a new task',
      async () => {
        const added = task();
        return [
          ['POST', 'tasks', JSON.stringify(added)],
          () => sql`SELECT count(*)::int FROM task_activity WHERE task_id = ${added.id}`,
        ];
      },
    ],
    [
      'an edit of a task',
      async () => {
        const id = await addTask();
        const change = {
          changeId: uuidv7(),
          changes: {
            title: { before: 'Made up', after: 'Edited' },
            description: { before: null, after: { version: uuidv7(), document: text('New') } },
          },
        };
        return [
          ['PATCH', `tasks/${id}`, JSON.stringify(change)],
          () => sql`SELECT count(*)::int FROM task_activity a JOIN tasks t ON t.id = a.task_id
            WHERE t.id = ${id} AND t.title = 'Edited' AND a.kind = 'updated'`,
        ];
      },
    ],
    [
      'a new comment',
      async () => {
        const added = comment(await addTask());
        return [
          ['POST', 'comments', JSON.stringify(added)],
          () => sql`SELECT count(*)::int FROM comment_activity WHERE comment_id = ${added.id}`,
        ];
      },
    ],
    [
      'a deleted comment',
      async () => {
        const added = comment(await addTask());
        await post('comments', added);
        return [
          ['DELETE', `comments/${added.id}`, ''],
          () => sql`SELECT (1 - count(*))::int AS count FROM comments WHERE id = ${added.id}`,
        ];
      },
    ],
    [
      'a reminder',
      async () => {
        const id = await addTask();
        return [
          ['PUT', `reminders/${id}`, JSON.stringify(reminder)],
          () => sql`SELECT count(*)::int FROM reminders WHERE task_id = ${id}`,
        ];
      },
    ],
    [
      'a new name of the workspace',
      async () => {
        const name = randomUUID();
        return [
          ['PATCH', `workspaces/${workspaceId}`, JSON.stringify({ name })],
          () => sql`SELECT count(*)::int FROM workspaces WHERE name = ${name}`,
        ];
      },
    ],
    [
      'a new file',
      async () => {
        const added = file(await addTask());
        return [
          ['POST', 'attachments', JSON.stringify(added)],
          () => sql`SELECT count(*)::int FROM attachments WHERE id = ${added.id}`,
        ];
      },
    ],
    [
      "a file's content",
      async () => {
        const id = await addFile(false);
        return [
          ['PUT', `attachments/${id}/content`, 'text'],
          () => sql`SELECT count(*)::int FROM attachments WHERE id = ${id} AND status = 'ready'`,
        ];
      },
    ],
    [
      'the undo of a removed file',
      async () => {
        const id = await addFile(true);
        await taken('DELETE', `attachments/${id}`, '');
        return [
          ['POST', `attachments/${id}/restore`, ''],
          () => sql`SELECT count(*)::int FROM attachments WHERE id = ${id} AND deleted_at IS NULL`,
        ];
      },
    ],
  ])(
    'takes %s once, or has the device send it again',
    async (_, prepare) => {
      const answers: number[] = [];
      for (let query = 0; ; query++) {
        const [[method, path, body], saved] = await prepare();
        left = query;
        const { status } = await request(method, path, body);
        // It has fewer queries than that.
        if (left !== null) break;
        answers.push(status);
        if (status >= 500) await taken(method, path, body);
        if (status < 300 || status >= 500) expect(await saved()).toEqual([{ count: 1 }]);
      }
      left = null;
      // Who asks, and at least one query more.
      expect(answers.length).toBeGreaterThan(2);
      // What was asked in a transaction that had begun fails with it. Anything else is asked again.
      expect(answers.filter((status) => ![200, 201, 500].includes(status))).toEqual([]);
      expect(answers.slice(0, 2)).not.toContain(500);
    },
    60_000,
  );

  it('keeps nothing of a transaction that fails, though its start was to be lost', async () => {
    const { db } = await import('../db/client');
    const id = uuidv7();
    left = 0;
    // With its `begin` answered but never sent, each query would be saved by itself.
    const failing = db.transaction(async (tx) => {
      await tx.insert(workspaces).values({ id, name: 'Made up', position: 'a0' });
      throw new Error('refused');
    });
    await expect(failing).rejects.toThrow('refused');
    expect(left).toBeNull();
    expect(await sql`SELECT FROM workspaces WHERE id = ${id}`).toHaveLength(0);
  });
});

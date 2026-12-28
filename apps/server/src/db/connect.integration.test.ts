import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  type AddressInfo,
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  STARTER_STATUSES,
  txidResponseSchema,
} from '@throw/shared';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connect } from './connect';
import { migrationsFolder } from './migrations';

const base = process.env.THROW_TEST_POSTGRES;
type Side = 'server' | 'postgres';
type At = (message: string, from: Side) => boolean;

describe.skipIf(!base)('the server on Postgres', () => {
  const name = `throw_connect_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let url: URL;
  let dir: string;

  beforeAll(async () => {
    control = connect(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    url = new URL(base!);
    url.pathname = name;
    sql = connect(url.href, { max: 1, onnotice: () => {} });
    await migrate(drizzle(sql), { migrationsFolder });
    dir = await mkdtemp(join(tmpdir(), 'throw-connect-'));
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  describe('sends and reads arrays', () => {
    const ids = [randomUUID(), randomUUID()];
    it.each([
      ['text', ['plain', 'with, comma', '{braces}', 'a "quote"', 'back\\slash', '', ' ', 'NULL']],
      ['text', ['two\nlines', 'emoji 🎯', null, "it's"]],
      ['text', []],
      ['uuid', ids],
      ['uuid', []],
    ])('of %s: %j', async (type, list) => {
      const as = sql.unsafe(`${type}[]`);
      const [row] = await sql`
        SELECT ${list}::${as} AS list, cardinality(${list}::${as}) AS length,
          ARRAY(SELECT unnest(${list}::${as})) AS again, NULL::${as} AS none`;
      expect(row).toEqual({ list, length: list.length, again: list, none: null });
    });
  });

  /** A way to Postgres that is shut, with all its connections, at the first message `cutAt` picks. */
  class Relay {
    cutAt: At | null = null;
    away = false;
    private server!: Server;
    private readonly pairs = new Set<[client: Socket, postgres: Socket]>();
    private onCut = () => {};

    async open() {
      this.server = createServer((client) => {
        if (this.away) return void client.on('error', () => {}).destroy();
        const way = createConnection(Number(url.port || 5432), url.hostname);
        this.pairs.add([client, way]);
        this.pass(client, way, 'server');
        this.pass(way, client, 'postgres');
      }).listen(0, '127.0.0.1');
      await once(this.server, 'listening');
      const through = new URL(url);
      through.hostname = '127.0.0.1';
      through.port = String((this.server.address() as AddressInfo).port);
      return through.href;
    }
    cut(at: At) {
      this.cutAt = at;
      return new Promise<'cut'>((resolve) => (this.onCut = () => resolve('cut')));
    }
    private pass(from: Socket, to: Socket, side: Side) {
      from
        .on('error', () => {})
        .on('close', () => to.destroy())
        .on('data', (data) => {
          if (this.away) return;
          if (!this.cutAt?.(data.toString('latin1'), side)) return void to.write(data);
          this.away = true;
          this.cutAt = null;
          this.closeAll();
          this.onCut();
        });
    }
    private closeAll() {
      for (const pair of this.pairs) for (const socket of pair) socket.destroySoon();
      this.pairs.clear();
    }
    /** Closes them, and waits until the server has closed its ends too, however busy it is. */
    async renew() {
      const closed = [...this.pairs].map(async ([client]) => {
        if (client.destroyed) return;
        // Not `once` of `node:events`: an answer that comes too late to be passed on would fail it.
        const gone = new Promise<void>((resolve) => client.once('close', () => resolve()));
        client.end();
        await gone;
      });
      this.pairs.clear();
      await Promise.all(closed);
    }
    close() {
      this.server.close();
      this.closeAll();
    }
  }

  /** The real server, on a database that it reaches at `databaseUrl`. */
  class Running {
    log = '';
    token = '';
    readonly child: ChildProcess;
    readonly exited: Promise<unknown[]>;

    constructor(databaseUrl: string) {
      this.child = spawn('node', ['--import', 'tsx', 'src/index.ts'], {
        env: {
          ...process.env,
          DATABASE_URL: databaseUrl,
          // Any that is free, which it says as it starts.
          PORT: '0',
          WEB_DIST_DIR: '',
          BACKUPS_DIR: dir,
          ATTACHMENTS_DIR: dir,
          REGISTRATION: 'open',
          AUTH_RATE_LIMIT: 'false',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.exited = once(this.child, 'exit');
      for (const stream of [this.child.stdout!, this.child.stderr!])
        stream.on('data', (chunk) => (this.log += chunk));
    }
    get address() {
      return /listening on (http:\S+)/.exec(this.log)?.[1];
    }
    send(path: string, body: object) {
      return fetch(`${this.address}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: process.env.BETTER_AUTH_URL!,
          [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
          ...(this.token && { authorization: `Bearer ${this.token}` }),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(25_000),
      });
    }
    async kill() {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return;
      this.child.kill('SIGKILL');
      await this.exited;
    }
  }

  describe('when it is cut off while it connects', () => {
    let relay: Relay | undefined;
    let server: Running | undefined;
    afterEach(async () => {
      await server?.kill();
      relay?.close();
    });

    let listens = 0;
    it.each<[string, At]>([
      // This was the package's own, for the types of arrays.
      [
        'at the first query of a connection',
        (message, from) => from === 'server' && /^[PQ]/.test(message) && !/listen/.test(message),
      ],
      [
        'as it listens a second time',
        (message, from) => from === 'server' && /listen "/.test(message) && ++listens === 2,
      ],
    ])(
      '%s, it stays up and works again',
      async (_, at) => {
        listens = 0;
        const way = new Relay();
        relay = way;
        const running = new Running(await way.open());
        server = running;
        const ended = running.exited.then(() => 'ended');
        expect(await Promise.race([way.cut(at), ended]), running.log).toBe('cut');
        const later = new Promise((resolve) => setTimeout(resolve, 1000, 'still up'));
        expect(await Promise.race([later, ended]), running.log).toBe('still up');
        way.away = false;
        // Refused for the password, which only the database can tell.
        const signIn = () =>
          running
            .send('/api/auth/sign-in/email', {
              email: 'nobody@example.com',
              password: 'not-a-password',
            })
            .then(
              ({ status }) => status,
              () => null,
            );
        await expect.poll(signIn, { timeout: 25_000, interval: 200 }).toBe(401);
        expect(running.child.exitCode, running.log).toBeNull();
      },
      45_000,
    );
  });

  describe('when it is cut off during a write', () => {
    const relay = new Relay();
    let server: Running;
    const projectId = uuidv7();
    const task = () => ({
      id: uuidv7(),
      projectId,
      title: 'Made up',
      description: null,
      descriptionVersion: null,
      position: 'a0',
      parentId: null,
    });

    beforeAll(async () => {
      server = new Running(await relay.open());
      await vi.waitFor(() => expect(server.address, server.log).toBeDefined(), { timeout: 20_000 });
      const signedUp = await server.send('/api/auth/sign-up/email', {
        name: 'Ada',
        email: 'ada@example.com',
        password: 'made-up-password',
      });
      server.token = signedUp.headers.get('set-auth-token') ?? '';
      expect(server.token, server.log).not.toBe('');
      const [workspace] = await sql`SELECT id FROM workspaces`;
      const made = await server.send('/api/projects', {
        id: projectId,
        workspaceId: workspace!.id,
        key: 'CUT',
        name: 'Made up',
        color: 'teal',
        icon: null,
        position: 'a0',
        statuses: STARTER_STATUSES.map((status) => ({
          ...status,
          id: uuidv7(),
          position: 'a0',
          isDefault: true,
        })),
      });
      expect(made.status, server.log).toBe(201);
    }, 60_000);
    afterAll(async () => {
      await server?.kill();
      relay.close();
    });

    it.each<[string, At, boolean]>([
      [
        'before its transaction',
        (message, from) => from === 'server' && /begin/.test(message),
        false,
      ],
      ['as it begins', (message, from) => from === 'postgres' && /BEGIN/.test(message), false],
      ['as it writes', (message, from) => from === 'server' && /insert into/.test(message), false],
      ['before it is saved', (message, from) => from === 'server' && /commit/.test(message), false],
      ['once it was saved', (message, from) => from === 'postgres' && /COMMIT/.test(message), true],
    ])(
      'stays up, and takes a change again that was cut off %s',
      async (_, at, saved) => {
        const added = task();
        const rows = async () =>
          (await sql`SELECT xmin::text AS txid FROM tasks WHERE id = ${added.id}`).map(({ txid }) =>
            Number(txid),
          );
        // On a new connection, where the text of each query is sent, and not only what it was named.
        await relay.renew();
        relay.cut(at);
        const failed = await server.send('/api/tasks', added);
        // Not a refusal, over which a device would drop the change.
        expect(failed.status, `${server.log} ${await failed.clone().text()}`).toBe(500);
        expect(relay.away).toBe(true);
        const [txid] = await rows();
        expect(txid !== undefined).toBe(saved);

        // With nobody there, each request fails, and the server goes on.
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(server.child.exitCode, server.log).toBeNull();
        relay.away = false;
        const again = await server.send('/api/tasks', added);
        expect(again.ok, server.log).toBe(true);
        const answer = txidResponseSchema.parse(await again.json());
        if (saved) expect(answer).toMatchObject({ txid: null, appliedTxid: txid });
        expect(await rows()).toEqual([saved ? txid : answer.txid]);
        expect(server.child.exitCode, server.log).toBeNull();
      },
      60_000,
    );

    // The last, as it ends the server.
    it('answers a write that is cut off as the server is told to stop, and still stops cleanly', async () => {
      await relay.renew();
      relay.cut((message, from) => {
        const now = from === 'server' && /insert into/.test(message);
        if (now) server.child.kill('SIGTERM');
        return now;
      });
      const added = task();
      expect((await server.send('/api/tasks', added)).status, server.log).toBe(500);
      expect(await server.exited, server.log).toEqual([0, null]);
      expect(server.log).not.toContain('Stopping took too long');
      expect(await sql`SELECT FROM tasks WHERE id = ${added.id}`).toHaveLength(0);
    }, 30_000);
  });
});

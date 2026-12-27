import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  type AddressInfo,
  createConnection,
  createServer,
  type Server,
  type Socket,
} from 'node:net';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { connect } from './connect';
import { migrationsFolder } from './migrations';

const base = process.env.THROW_TEST_POSTGRES;

describe.skipIf(!base)('the server on Postgres', () => {
  const name = `throw_connect_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let url: URL;

  beforeAll(async () => {
    control = connect(base!, { max: 1 });
    await control`CREATE DATABASE ${control(name)}`;
    url = new URL(base!);
    url.pathname = name;
    sql = connect(url.href, { max: 1, onnotice: () => {} });
    await migrate(drizzle(sql), { migrationsFolder });
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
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

  describe('when it is cut off while it connects', () => {
    let relay: Server | undefined;
    let child: ChildProcess | undefined;
    const pairs = new Set<Socket[]>();

    afterEach(async () => {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await once(child, 'exit');
      }
      relay?.close();
      for (const pair of pairs) for (const socket of pair) socket.destroy();
    });

    /** A way to Postgres that is shut with all its connections at the first message `at` picks. */
    async function relayed(at: (message: string, from: 'server' | 'postgres') => boolean) {
      let shut = false;
      let onShut = () => {};
      const cut = new Promise<void>((resolve) => (onShut = resolve));
      const open = async (port: number) => {
        relay = createServer((server) => {
          const postgres = createConnection(Number(url.port || 5432), url.hostname);
          const pair = [server, postgres];
          pairs.add(pair);
          const pass = (from: Socket, to: Socket, side: 'server' | 'postgres') =>
            from
              .on('error', () => {})
              .on('close', () => to.destroy())
              .on('data', (data) => {
                if (shut || !at(data.toString('latin1'), side)) return void to.write(data);
                shut = true;
                relay!.close();
                // What Postgres said last still arrives, as before any end of a connection.
                if (side === 'postgres') to.write(data);
                for (const pair of pairs) for (const socket of pair) socket.destroySoon();
                pairs.clear();
                onShut();
              });
          pass(server, postgres, 'server');
          pass(postgres, server, 'postgres');
        }).listen(port, '127.0.0.1');
        await once(relay, 'listening');
        return (relay.address() as AddressInfo).port;
      };
      const port = await open(0);
      const through = new URL(url);
      through.hostname = '127.0.0.1';
      through.port = String(port);
      return { url: through.href, cut, reopen: () => open(port) };
    }

    let listens = 0;
    it.each<[string, Parameters<typeof relayed>[0]]>([
      // This was the package's own, for the types of arrays.
      [
        'at the first query of a connection',
        (message, from) => from === 'server' && /^[PQ]/.test(message) && !/listen/.test(message),
      ],
      [
        'as it listens a second time',
        (message, from) => from === 'server' && /listen "/.test(message) && ++listens === 2,
      ],
      ['in a transaction', (message, from) => from === 'postgres' && /BEGIN/.test(message)],
    ])(
      '%s, it stays up and works again',
      async (_, at) => {
        listens = 0;
        const way = await relayed(at);
        const free = createServer().listen(0, '127.0.0.1');
        await once(free, 'listening');
        const port = (free.address() as AddressInfo).port;
        free.close();
        const origin = `http://localhost:${port}`;
        const server = spawn('node', ['--import', 'tsx', 'src/index.ts'], {
          env: {
            ...process.env,
            DATABASE_URL: way.url,
            PORT: String(port),
            BETTER_AUTH_URL: origin,
            WEB_DIST_DIR: '',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child = server;
        let log = '';
        for (const stream of [server.stdout, server.stderr])
          stream.on('data', (chunk) => (log += chunk));
        const ended = once(server, 'exit').then(() => 'ended');

        expect(await Promise.race([way.cut.then(() => 'cut'), ended]), log).toBe('cut');
        const later = new Promise((resolve) => setTimeout(resolve, 1000, 'still up'));
        expect(await Promise.race([later, ended]), log).toBe('still up');
        await way.reopen();
        // Refused for the password, which only the database can tell.
        const signIn = () =>
          fetch(`${origin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin },
            body: JSON.stringify({ email: 'nobody@example.com', password: 'not-a-password' }),
            signal: AbortSignal.timeout(2000),
          }).then(
            ({ status }) => status,
            () => null,
          );
        await expect.poll(signIn, { timeout: 25_000, interval: 200 }).toBe(401);
        expect(server.exitCode, log).toBeNull();
      },
      45_000,
    );
  });
});

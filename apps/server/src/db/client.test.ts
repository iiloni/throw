import { once } from 'node:events';
import { type AddressInfo, createServer, type Socket } from 'node:net';
import type { TransactionSql } from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Messages of Postgres: signed in and ready, and a simple query done. */
const WELCOME = 'R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I';
const done = (command: string, state: 'I' | 'T') =>
  `C\0\0\0${String.fromCharCode(command.length + 5)}${command}\0Z\0\0\0\x05${state}`;

const ENDINGS = {
  'closes it': (socket: Socket) => void socket.end(),
  'resets it': (socket: Socket) => void socket.resetAndDestroy(),
};

let uncaught: unknown[];
const note = (error: unknown) => void uncaught.push(error);
let close: (() => Promise<unknown>) | undefined;

beforeEach(() => {
  uncaught = [];
  process.on('uncaughtException', note);
  process.on('unhandledRejection', note);
});
afterEach(async () => {
  await close?.();
  close = undefined;
  process.off('uncaughtException', note);
  process.off('unhandledRejection', note);
  vi.unstubAllEnvs();
  vi.resetModules();
});

/** The server's client, on a Postgres that `asked` tells each query, with the socket it came on. */
async function clientOf(asked: (query: string, socket: Socket) => void) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket.on('error', () => {}));
    socket.once('data', () => {
      socket.write(WELCOME, 'latin1');
      socket.on('data', (data) => {
        // Queries sent at once can come together. The first byte says what a message is.
        for (let at = 0; at < data.length; at += 1 + data.readUInt32BE(at + 1))
          if (data[at] === 0x51 || data[at] === 0x50)
            asked(data.toString('latin1', at + 5, at + 1 + data.readUInt32BE(at + 1)), socket);
      });
    });
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  vi.stubEnv('DATABASE_URL', `postgres://throw:throw@127.0.0.1:${port}/throw`);
  const { sql } = await import('./client');
  close = async () => {
    await sql.end({ timeout: 0 });
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  return sql;
}

const answer = (query: string, socket: Socket) => {
  if (/begin/.test(query)) socket.write(done('BEGIN', 'T'), 'latin1');
  else if (/rollback to|savepoint/.test(query)) socket.write(done('SAVEPOINT', 'T'), 'latin1');
  else if (/rollback|commit/.test(query)) socket.write(done('COMMIT', 'I'), 'latin1');
  else socket.write(done('SELECT', /in transaction/.test(query) ? 'T' : 'I'), 'latin1');
};

/** Long enough for all that a lost connection sets off, such as a write put off to the next turn. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

// An error that nobody catches ends the server, and these come from inside the `postgres` package.
describe.each(Object.entries(ENDINGS))('when Postgres goes away and %s', (_, end) => {
  it('fails only the query that is the first on a connection', async () => {
    const queries: string[] = [];
    let cut = false;
    const sql = await clientOf((query, socket) => {
      queries.push(query);
      if (cut) return answer(query, socket);
      cut = true;
      end(socket);
    });
    await expect(sql.unsafe('SELECT mine')).rejects.toThrow(/CONNECTION_CLOSED|ECONNRESET/);
    await settled();
    // The package asked for the types of arrays before that, and nobody caught what became of it.
    expect(queries).toEqual([expect.stringContaining('SELECT mine')]);
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });

  it.each([
    ['its first query', false],
    ['the first query of a savepoint', true],
  ])('fails only a transaction that waits for %s', async (_, nested) => {
    let cut = false;
    const sql = await clientOf((query, socket) => {
      if (cut || /begin|savepoint/.test(query)) return answer(query, socket);
      cut = true;
      end(socket);
    });
    const transaction = sql.begin((tx) =>
      nested
        ? tx.savepoint((inner) => inner.unsafe('SELECT in transaction'))
        : tx.unsafe('SELECT in transaction'),
    );
    await expect(transaction).rejects.toThrow(/CONNECTION_CLOSED|ECONNRESET/);
    await settled();
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });

  it.each([
    ['goes on', async () => {}],
    ['asks more', async (tx: TransactionSql) => void (await tx.unsafe('SELECT in transaction'))],
  ])('fails only a transaction that %s after its query failed', async (_, then) => {
    let cut = false;
    const sql = await clientOf((query, socket) => {
      if (cut || /begin/.test(query)) return answer(query, socket);
      cut = true;
      end(socket);
    });
    const transaction = sql.begin(async (tx) => {
      try {
        await tx.unsafe('SELECT in transaction');
      } catch {
        await then(tx);
      }
    });
    await expect(transaction).rejects.toThrow(/CONNECTION_CLOSED|ECONNRESET/);
    await settled();
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });

  it('lets a transaction clean up when a savepoint in it is cut off', async () => {
    const sql = await clientOf((query, socket) =>
      /SELECT/.test(query) ? end(socket) : answer(query, socket),
    );
    const cleaned = vi.fn();
    const transaction = sql.begin((tx) =>
      tx.savepoint((inner) => inner.unsafe('SELECT in transaction')).finally(cleaned),
    );
    await expect(transaction).rejects.toThrow(/CONNECTION_CLOSED|ECONNRESET/);
    await settled();
    expect(cleaned).toHaveBeenCalledOnce();
    expect(uncaught).toEqual([]);
  });

  it.each([
    ['asks more', 'SELECT in transaction'],
    ['commits', null],
  ])('fails only a transaction that %s after it was busy elsewhere', async (_, query) => {
    let held: Socket | undefined;
    const later: string[] = [];
    const sql = await clientOf((query, socket) => {
      if (held) later.push(query);
      answer(query, socket);
      held ??= socket;
    });
    let resumed = false;
    const transaction = sql.begin(async (tx) => {
      end(held!);
      await settled();
      resumed = true;
      if (query) await tx.unsafe(query);
    });
    await expect(transaction).rejects.toThrow(/CONNECTION_CLOSED|ECONNRESET/);
    await expect.poll(() => resumed).toBe(true);
    await settled();
    expect(later).toEqual([]);
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });
});

it('goes on after a savepoint that fails by itself', async () => {
  const queries: string[] = [];
  const sql = await clientOf((query, socket) => {
    queries.push(/begin|rollback|savepoint|commit|SELECT \w+/.exec(query)![0]);
    answer(query, socket);
  });
  await sql.begin(async (tx) => {
    const failing = tx.savepoint(async () => {
      throw new Error('refused');
    });
    await expect(failing).rejects.toThrow('refused');
    await tx.unsafe('SELECT in transaction');
  });
  expect(queries).toEqual(['begin', 'savepoint', 'rollback', 'SELECT in', 'commit']);
});

it('sends no array with a gap or another array in it', async () => {
  const sql = await clientOf(answer);
  const { serialize } = (
    sql.options as unknown as { types: { arrays: { serialize: (list: unknown) => unknown } } }
  ).types.arrays;
  expect(() => serialize(['a', undefined])).toThrow(/undefined/);
  expect(() => serialize([['a']])).toThrow(/array/);
});

it('rolls back a transaction that fails by itself, and runs a list of queries in one', async () => {
  const queries: string[] = [];
  const sql = await clientOf((query, socket) => {
    queries.push(/begin|rollback|commit|SELECT \w+/.exec(query)![0]);
    answer(query, socket);
  });
  const failing = sql.begin(async () => {
    throw new Error('refused');
  });
  await expect(failing).rejects.toThrow('refused');
  await sql.begin((tx) => [tx.unsafe('SELECT in transaction'), tx.unsafe('SELECT in transaction')]);
  expect(queries).toEqual(['begin', 'rollback', 'begin', 'SELECT in', 'SELECT in', 'commit']);
});

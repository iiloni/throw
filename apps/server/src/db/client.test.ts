import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { type AddressInfo, createServer, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TLSSocket } from 'node:tls';
import type { Sql, TransactionSql } from 'postgres';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WAL_NUDGE_MS } from './walNudge';

/** Messages of Postgres: signed in and ready, and a simple query done. */
const WELCOME = 'R\0\0\0\x08\0\0\0\0Z\0\0\0\x05I';
const done = (command: string, state: 'I' | 'T') =>
  `C\0\0\0${String.fromCharCode(command.length + 5)}${command}\0Z\0\0\0\x05${state}`;

/** An error, after which a query is over only with `Z`. */
const error = (severity: string, code: string) => {
  const fields = `S${severity}\0V${severity}\0C${code}\0Mno\0\0`;
  return `E\0\0\0${String.fromCharCode(fields.length + 4)}${fields}`;
};

const ENDINGS = {
  'closes it': (socket: Socket) => void socket.end(),
  'resets it': (socket: Socket) => void socket.resetAndDestroy(),
};

// The first import can take seconds on a busy machine. A test that it made too late would go on during
// the next one, on that one's Postgres.
beforeAll(async () => {
  vi.stubEnv('DATABASE_URL', 'postgres://throw:throw@127.0.0.1:1/throw');
  await import('./client');
  vi.unstubAllEnvs();
  vi.resetModules();
}, 60_000);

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

const welcome = (socket: Socket) => void socket.write(WELCOME, 'latin1');

/** Greets who connects, and then passes on each query. */
function serve(socket: Socket, asked: (query: string, socket: Socket) => void, greet = welcome) {
  socket.once('data', () => {
    greet(socket);
    socket.on('data', (data) => {
      // Queries sent at once can come together. The first byte says what a message is.
      for (let at = 0; at < data.length; at += 1 + data.readUInt32BE(at + 1))
        if (data[at] === 0x51 || data[at] === 0x50)
          asked(data.toString('latin1', at + 5, at + 1 + data.readUInt32BE(at + 1)), socket);
    });
  });
}

/** The server's client, on a Postgres that `asked` tells each query, with the socket it came on. */
async function clientOf(asked: (query: string, socket: Socket) => void, greet = welcome) {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket.on('error', () => {}));
    serve(socket, asked, greet);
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

/**
 * Long enough to see that nothing more comes of a lost connection, such as a write put off to the next
 * turn. For what does come, wait for that: on a busy machine it can take longer.
 */
const settled = () => new Promise((resolve) => setTimeout(resolve, 100));
/** For what does happen, on a busy machine too. */
const SOON = { timeout: 4000 };

/** Has the client's own sockets noted from here on, to wait until those open by then have closed. */
function ownSockets() {
  const opened = vi.spyOn(Socket.prototype, 'connect');
  return () => {
    const sockets = opened.mock.contexts as Socket[];
    opened.mockRestore();
    const closed = sockets
      .filter((socket) => !socket.closed)
      .map((socket) => new Promise<void>((resolve) => socket.once('close', () => resolve())));
    return Promise.all(closed);
  };
}
const LOST = /CONNECTION_CLOSED|ECONNRESET/;
/** By its code, which not every message names. */
const lost = { code: expect.stringMatching(LOST) };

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
    await expect(sql.unsafe('SELECT mine')).rejects.toThrow(LOST);
    await settled();
    // The package would ask for the types of arrays before that, and nobody catch what became of it.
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
    await expect(transaction).rejects.toThrow(LOST);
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
    await expect(transaction).rejects.toThrow(LOST);
    await settled();
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });

  it.each([
    ['', false],
    [' in a savepoint', true],
  ])('answers each of several queries that ran at the same time%s', async (_, nested) => {
    const asked: string[] = [];
    const sql = await clientOf((query, socket) => {
      const [, name] = /SELECT (\w+) in transaction/.exec(query) ?? [];
      if (name) asked.push(name);
      if (name === 'second') end(socket);
      else answer(query, socket);
    });
    let outcomes: PromiseSettledResult<unknown>[] = [];
    const cleaned = vi.fn();
    const several = async (tx: TransactionSql) => {
      try {
        // With a value, one has to be described first, and the package holds back those after it.
        outcomes = await Promise.allSettled([
          tx.unsafe('SELECT first in transaction'),
          tx.unsafe('SELECT second in transaction $1', ['made up']),
          tx.unsafe('SELECT third in transaction $1', ['made up']),
          tx.unsafe('SELECT fourth in transaction'),
        ]);
      } finally {
        cleaned();
      }
    };
    const transaction = sql.begin((tx) => (nested ? tx.savepoint(several) : several(tx)));
    await expect(transaction).rejects.toThrow(LOST);
    await settled();
    expect(asked).toEqual(['first', 'second']);
    expect(cleaned).toHaveBeenCalledOnce();
    // The first was answered before, and stays so.
    const statuses = outcomes.map(({ status }) => status);
    expect(statuses).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected']);
    expect(uncaught).toEqual([]);
  });

  it.each([
    ['was held back', false],
    ['is asked after the cut', true],
  ])('is not stopped by a query that %s and nobody waits for', async (_, late) => {
    const sql = await clientOf((query, socket) =>
      /SELECT/.test(query) ? end(socket) : answer(query, socket),
    );
    const asked = vi.fn();
    const ask = (tx: TransactionSql) => {
      asked();
      tx.unsafe('SELECT unwatched $1', ['made up']).execute();
    };
    let over = () => {};
    const ended = new Promise<void>((resolve) => (over = resolve));
    const transaction = sql.begin(async (tx) => {
      const waited = tx.unsafe('SELECT in transaction $1', ['made up']).execute();
      if (!late) ask(tx);
      await waited.catch(() => {});
      await ended;
      if (late) ask(tx);
    });
    await expect(transaction).rejects.toThrow(LOST);
    over();
    await settled();
    expect(asked).toHaveBeenCalledOnce();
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
    await expect(transaction).rejects.toThrow(LOST);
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
    const closed = ownSockets();
    const transaction = sql.begin(async (tx) => {
      const gone = closed();
      end(held!);
      await gone;
      resumed = true;
      if (query) await tx.unsafe(query);
    });
    await expect(transaction).rejects.toThrow(LOST);
    await expect.poll(() => resumed, SOON).toBe(true);
    await settled();
    expect(later).toEqual([]);
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });

  it('does not report a transaction as saved whose commit nobody answers', async () => {
    const queries: string[] = [];
    const sql = await clientOf((query, socket) => {
      queries.push(query);
      if (/commit/.test(query)) end(socket);
      else answer(query, socket);
    });
    await expect(sql.begin((tx) => tx.unsafe('SELECT in transaction'))).rejects.toThrow(LOST);
    await new Promise((resolve) => setTimeout(resolve, WAL_NUDGE_MS + 100));
    // The change is sent again, and that transaction is followed by the look at the WAL sender.
    expect(queries.join()).not.toContain('pg_stat_replication');
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });
});

describe('when a connection is reset', () => {
  // Until it says that it closed, later in the same turn, the package takes it for open.
  const MOMENTS = {
    'as it is': (start: () => void) => queueMicrotask(start),
    'at the end of that turn': (start: () => void) => void setImmediate(start),
  };

  it.each(Object.entries(MOMENTS))('runs what is asked %s on another', async (_, at) => {
    const opened = vi.spyOn(Socket.prototype, 'connect');
    let held: Socket | undefined;
    const queries: string[] = [];
    const sql = await clientOf((query, socket) => {
      held ??= socket;
      if (held !== socket) queries.push(/begin|commit|SELECT \w+/.exec(query)![0]);
      answer(query, socket);
    });
    await sql.unsafe('SELECT first');
    const own = opened.mock.contexts[0] as Socket;
    opened.mockRestore();
    const work = new Promise((resolve, reject) => {
      own.prependOnceListener('error', () =>
        at(() => {
          Promise.all([
            sql.unsafe('SELECT plain'),
            sql.begin((tx) => tx.unsafe('SELECT in transaction')),
            sql.notify('made up', ''),
          ]).then(resolve, reject);
        }),
      );
    });
    held!.resetAndDestroy();
    // Given to the one that is gone, they would be answered with nothing, or wait for 30 seconds.
    await work;
    expect(queries.sort()).toEqual([
      'SELECT in',
      'SELECT pg_notify',
      'SELECT plain',
      'begin',
      'commit',
    ]);
    expect(uncaught).toEqual([]);
  });

  it('sends nothing more in a transaction that asks at that moment', async () => {
    const opened = vi.spyOn(Socket.prototype, 'connect');
    let held: Socket | undefined;
    const sql = await clientOf((query, socket) => {
      held ??= socket;
      answer(query, socket);
    });
    let ask: (() => void) | undefined;
    const transaction = sql.begin(async (tx) => {
      await new Promise<void>((resolve) => (ask = resolve));
      await tx.unsafe('SELECT in transaction');
    });
    // It has begun, and waits.
    await expect.poll(() => ask, SOON).toBeDefined();
    (opened.mock.contexts[0] as Socket).prependOnceListener('error', () => setImmediate(ask!));
    opened.mockRestore();
    held!.resetAndDestroy();
    await expect(transaction).rejects.toThrow(LOST);
    await sql.unsafe('SELECT again');
    expect(uncaught).toEqual([]);
  });
});

it.each<[string, string, string, (sql: Sql) => () => Promise<unknown>]>([
  ['that it ends the connection', 'FATAL', '57P01', (sql) => () => sql`SELECT again`.simple()],
  ['that it took too long', 'FATAL', '25P04', (sql) => () => sql.begin(async () => {})],
  ['why a query failed', 'ERROR', '23505', (sql) => () => sql.begin(async () => {})],
])(
  'fails only one query when the last that Postgres says is %s',
  async (_, severity, code, nextOf) => {
    let cut = false;
    const sql = await clientOf((query, socket) => {
      if (cut) return answer(query, socket);
      cut = true;
      socket.end(error(severity, code), 'latin1');
    });
    await expect(sql.unsafe('SELECT mine')).rejects.toThrow(LOST);
    // The next on the same connection would fail with what was said to the last. This takes all ten.
    const next = nextOf(sql);
    await Promise.all(Array.from({ length: 10 }, next));
    expect(uncaught).toEqual([]);
  },
);

describe('when Postgres takes no new connections', () => {
  // From a pooler, an error can lack the field that the package reads its severity from.
  const refusal = 'SFATAL\0C08P01\0Mno\0\0';
  const FROM_POOLER = `E\0\0\0${String.fromCharCode(refusal.length + 4)}${refusal}`;

  it.each([
    ['is full', '53300', error('FATAL', '53300')],
    ['is stopping', '57P01', error('FATAL', '57P01')],
    ['is behind a pooler that refuses', '08P01', FROM_POOLER],
  ])('says so when it %s, also after others have worked', async (_, code, said) => {
    let refuses = true;
    let refused = 0;
    const sockets: Socket[] = [];
    const sql = await clientOf(answer, (socket) => {
      sockets.push(socket);
      if (!refuses) return welcome(socket);
      refused++;
      socket.end(said, 'latin1');
    });
    await expect(sql.unsafe('SELECT mine')).rejects.toMatchObject({ code });
    await expect(sql.begin(async () => {})).rejects.toMatchObject({ code });
    expect(refused).toBe(2);

    refuses = false;
    const closed = ownSockets();
    await Promise.all(Array.from({ length: 10 }, () => sql.unsafe('SELECT works')));
    refuses = true;
    const gone = closed();
    for (const socket of sockets) socket.destroy();
    await gone;
    await expect(sql.unsafe('SELECT mine')).rejects.toMatchObject({ code });
    // Each of the ten could have failed it with an error of its last query. After that, it is told.
    expect(refused).toBeLessThanOrEqual(2 + 11);
    expect(uncaught).toEqual([]);
  });

  it('fails a query when a proxy closes each connection without a word', async () => {
    let tries = 0;
    const sql = await clientOf(answer, (socket) => {
      tries++;
      socket.end();
    });
    await expect(sql.unsafe('SELECT mine')).rejects.toMatchObject({ code: 'ECONNRESET' });
    await expect(sql.begin(async () => {})).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(tries).toBe(2);
    expect(uncaught).toEqual([]);
  });
});

describe('with several hosts', () => {
  const asked: string[] = [];
  const sockets = new Set<Socket>();
  /** Whether the first host turns connections away, as while it starts. */
  let refuses = false;
  /** Whether it is cut off at each query, and what it says before that. */
  let isCut = false;
  let farewell = '';
  /** The connection that was last asked to listen. */
  let listening: Socket | undefined;
  /** Whether it answers nobody, and closes nothing. */
  let isSilent = false;
  /** The connections with a query that it left without an answer. */
  const waiting: Socket[] = [];
  /** The new connections that it got since, and what it says to them all the same. */
  const ignored: Socket[] = [];
  let greeting = '';

  async function connectToBoth(options?: Parameters<typeof import('./connect').connect>[1]) {
    const listen = async (name: string) => {
      const server = createServer((socket) => {
        sockets.add(socket.on('error', () => {}));
        serve(
          socket,
          (query, on) => {
            asked.push(name);
            if (/listen/.test(query)) listening = on;
            if (name === 'first' && isSilent) return void waiting.push(on);
            if (name === 'first' && isCut) on.end(farewell, 'latin1');
            else answer(query, on);
          },
          (on) => {
            if (name === 'first' && isSilent) {
              ignored.push(on);
              on.write(greeting, 'latin1');
            } else if (name === 'first' && refuses) on.end(error('FATAL', '57P03'), 'latin1');
            else welcome(on);
          },
        );
      }).listen(0, '127.0.0.1');
      await once(server, 'listening');
      return { server, at: `127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    const [first, second] = [await listen('first'), await listen('second')];
    const { connect } = await import('./connect');
    const sql = connect(`postgres://throw:throw@${first.at},${second.at}/throw`, options);
    close = async () => {
      await sql.end({ timeout: 0 });
      cut();
      first.server.close();
      second.server.close();
    };
    return { sql, first };
  }
  const cut = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  beforeEach(() => {
    asked.length = 0;
    refuses = false;
    isCut = false;
    farewell = '';
    listening = undefined;
    isSilent = false;
    waiting.length = 0;
    ignored.length = 0;
    greeting = '';
  });

  it('uses the first until it is gone', async () => {
    const { sql, first } = await connectToBoth();
    await Promise.all(Array.from({ length: 4 }, () => sql.unsafe('SELECT one')));
    expect(new Set(asked)).toEqual(new Set(['first']));
    // Another connection, once those have worked.
    cut();
    await expect
      .poll(() => sql.unsafe('SELECT again').then(() => asked.at(-1), String), { timeout: 5000 })
      .toBe('first');
    first.server.close();
    cut();
    await expect
      .poll(() => sql.unsafe('SELECT again').then(() => asked.at(-1), String), { timeout: 15_000 })
      .toBe('second');
    expect(uncaught).toEqual([]);
  }, 25_000);

  it('stays with the first when a connection is lost before its first answer', async () => {
    isCut = true;
    const { sql } = await connectToBoth();
    const closed = ownSockets();
    // The package would answer it with nothing, as if it had been run, once it has connected again.
    await expect(sql.unsafe('SELECT one')).rejects.toMatchObject(lost);
    await expect(sql.begin(async () => {})).rejects.toMatchObject(lost);
    expect(asked).toEqual(['first', 'first']);
    await closed();
    isCut = false;
    await sql.unsafe('SELECT again');
    expect(asked).toEqual(['first', 'first', 'first']);
    expect(uncaught).toEqual([]);
  });

  it('stays with the first when only the connection that listens is lost', async () => {
    const { sql } = await connectToBoth();
    await sql.listen('made up', () => {});
    listening!.destroy();
    // The package listens again by itself, and others need connections too.
    await expect.poll(() => asked.length, SOON).toBe(2);
    await Promise.all([sql.unsafe('SELECT one'), sql.unsafe('SELECT two')]);
    expect(new Set(asked)).toEqual(new Set(['first']));
    expect(uncaught).toEqual([]);
  });

  it('stays with the first when connections close that were made after it had stopped', async () => {
    const { sql } = await connectToBoth({ max: 2 });
    const askBoth = () =>
      Promise.allSettled([sql.unsafe('SELECT one'), sql.unsafe('SELECT two')]).then((outcomes) =>
        outcomes.map(({ status }) => status),
      );
    isCut = true;
    farewell = error('FATAL', '57P01');
    expect(await askBoth()).toEqual(['rejected', 'rejected']);
    isCut = false;
    // What was said to those before is kept for the next. So these are sent again, maybe both on one.
    expect(await askBoth()).toEqual(['fulfilled', 'fulfilled']);
    cut();
    await settled();
    expect(await askBoth()).toEqual(['fulfilled', 'fulfilled']);
    expect(new Set(asked)).toEqual(new Set(['first']));
    expect(uncaught).toEqual([]);
  });

  /** Has a query wait for a new connection to the first host while an older one still works. */
  async function askForAnother(sql: Sql) {
    await sql.unsafe('SELECT one');
    isSilent = true;
    const late = sql.unsafe('SELECT late').execute();
    await expect.poll(() => waiting.length, SOON).toBe(1);
    const next = sql.unsafe('SELECT next').execute();
    next.catch(() => {});
    await expect.poll(() => ignored.length, SOON).toBe(1);
    // An answer that was on its way arrives, and the older connection is free again.
    answer('SELECT late', waiting[0]!);
    await late;
    // In an object, or it would be waited for here.
    return { next };
  }

  it.each([
    ['', ''],
    [' after a few words', WELCOME.slice(0, 9)],
  ])(
    'uses the next once the first has vanished%s, though connections to it are still open',
    async (_, words) => {
      greeting = words;
      const { sql } = await connectToBoth({ max: 2, connect_timeout: 1 });
      const { next } = await askForAnother(sql);
      sql
        .unsafe('SELECT lost')
        .execute()
        .catch(() => {});
      await expect.poll(() => waiting.length, SOON).toBe(2);
      await expect(next).rejects.toMatchObject({ code: 'CONNECT_TIMEOUT' });
      await sql.unsafe('SELECT again');
      expect(asked).toEqual(['first', 'first', 'first', 'second']);
      expect(uncaught).toEqual([]);
    },
    15_000,
  );

  it('uses the next once the first is full, and runs what waited on an older connection', async () => {
    const { sql } = await connectToBoth({ max: 2 });
    const { next } = await askForAnother(sql);
    ignored[0]!.end(error('FATAL', '53300'), 'latin1');
    // Asked again, on the connection that is open. It stays so when the refused one has closed.
    await expect.poll(() => waiting.length, SOON).toBe(2);
    await settled();
    answer('SELECT next', waiting[1]!);
    await next;
    isSilent = false;
    cut();
    await settled();
    await sql.unsafe('SELECT again');
    expect(asked).toEqual(['first', 'first', 'first', 'second']);
    expect(uncaught).toEqual([]);
  });

  it('uses the next while the first turns connections away', async () => {
    refuses = true;
    const { sql } = await connectToBoth();
    await expect
      .poll(() => sql.unsafe('SELECT one').then(() => asked.at(-1), String), { timeout: 5000 })
      .toBe('second');
    expect(uncaught).toEqual([]);
  }, 10_000);
});

it.each([
  ['one host', ''],
  // Nothing listens there.
  ['the first of several hosts', ',127.0.0.1:1'],
])('works over TLS with %s, also after a cut', async (_, others) => {
  const dir = await mkdtemp(join(tmpdir(), 'throw-tls-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  execFileSync(
    'openssl',
    // biome-ignore format: one line
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert],
    { stdio: 'ignore' },
  );
  const identity = { key: await readFile(key), cert: await readFile(cert) };
  await rm(dir, { recursive: true });
  let cut: 'none' | 'next' | 'done' = 'none';
  const sockets: Socket[] = [];
  const plain = createServer((socket) => {
    sockets.push(socket.on('error', () => {}));
    // It asks whether it may, and starts once it hears that it does.
    socket.once('data', () => {
      const secure = new TLSSocket(socket, { isServer: true, ...identity });
      serve(
        secure.on('error', () => {}),
        (query) => {
          if (cut !== 'next') return answer(query, secure);
          cut = 'done';
          socket.resetAndDestroy();
        },
      );
      socket.write('S');
    });
  }).listen(0, '127.0.0.1');
  await once(plain, 'listening');
  const { port } = plain.address() as AddressInfo;
  const { connect } = await import('./connect');
  const sql = connect(`postgres://throw:throw@127.0.0.1:${port}${others}/throw?sslmode=require`);
  close = async () => {
    await sql.end({ timeout: 0 });
    for (const socket of sockets) socket.destroy();
    plain.close();
  };
  await sql.unsafe('SELECT first');
  for (let times = 0; times < 2; times++) {
    cut = 'next';
    const transaction = sql.begin((tx) => tx.unsafe('SELECT in transaction'));
    await expect(transaction).rejects.toThrow(LOST);
    await settled();
    await sql.unsafe('SELECT again');
    await sql.begin((tx) => tx.unsafe('SELECT in transaction'));
    for (const socket of sockets) socket.destroy();
    await settled();
    cut = 'next';
    await expect(sql.unsafe('SELECT lost')).rejects.toMatchObject(lost);
    await settled();
    await sql.unsafe('SELECT again');
  }
  expect(uncaught).toEqual([]);
});

it('looks at the WAL sender once after transactions that were saved', async () => {
  const queries: string[] = [];
  const sql = await clientOf((query, socket) => {
    queries.push(query);
    answer(query, socket);
  });
  expect(await sql.begin(async () => 'saved')).toBe('saved');
  const looks = () => queries.filter((query) => query.includes('pg_stat_replication')).length;
  await expect.poll(looks, SOON).toBe(1);
  expect(uncaught).toEqual([]);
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

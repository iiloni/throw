import { AsyncLocalStorage } from 'node:async_hooks';
import { Socket } from 'node:net';
import { setImmediate as nextTurn, setTimeout as pause } from 'node:timers/promises';
import postgres from 'postgres';

/** One element of an array as Postgres writes it: quoted, with backslashes before `"` and `\`, or bare. */
const ELEMENT = /"((?:[^"\\]|\\.)*)"|([^,{}]+)/gs;

/**
 * The two kinds of arrays that Throw uses, by the numbers Postgres gives them everywhere: `text[]`
 * and `uuid[]`. The package would ask for those of all arrays as it connects (see `connect`). An
 * array of any other type arrives as text, so cast it to one of these.
 */
const arrays = {
  to: 1009,
  from: [1009, 2951],
  // A column's list comes as text already, which Drizzle makes of it.
  serialize: (list: unknown) => {
    if (!Array.isArray(list)) return list;
    const items = list.map((item) => {
      if (item === undefined || Array.isArray(item))
        throw new Error('An array for Postgres cannot hold undefined or another array.');
      return item === null ? 'NULL' : `"${String(item).replace(/["\\]/g, (char) => `\\${char}`)}"`;
    });
    return `{${items.join()}}`;
  },
  parse: (text: string) =>
    [...text.matchAll(ELEMENT)].map(([, quoted, bare]) =>
      quoted !== undefined ? quoted.replace(/\\(.)/gs, '$1') : bare === 'NULL' ? null : bare,
    ),
};

/**
 * Opens connections to Postgres whose loss fails the queries on them, and nothing else. In four
 * places the `postgres` package does more when a connection is cut:
 *
 * - Its own query for the types of arrays, right after it connects, throws where nobody can catch
 *   it, which would stop the server. It is turned off here.
 * - So does a query in a transaction whose connection is gone (`endCutTransactions`).
 * - Until a connection that is gone says so, in the same turn of the event loop, it is still given
 *   queries. They would be answered with nothing, as if they had been run, or hold the connection up
 *   for good. The next can also fail with an error that was meant for the last (`holdWhileClosing`).
 * - With several hosts, the first query on a connection that is lost gets no error. It is answered with
 *   nothing too, once that has connected again (`watchFirst`).
 *
 * Do not use `sql.reserve()`: without that first query it never answers on a new connection.
 */
export function connect(url: string, options: postgres.Options<Record<string, never>> = {}) {
  const sockets = new Sockets();
  const sql = postgres(url, {
    ...options,
    fetch_types: false,
    types: { arrays },
    socket: (to: Address) => sockets.open(to),
  } as unknown as postgres.Options<Record<string, never>>) as postgres.Sql;
  if (sql.options.host.length > 1) sockets.noteLetIn(sql);
  const held = holdWhileClosing(sql, sockets);
  endCutTransactions(sql, sockets);
  return held;
}

type Address = {
  host: string[];
  port: number[];
  path: string | false;
  target_session_attrs?: string | null;
};

const unanswered = () =>
  Object.assign(new Error('The connection to Postgres was closed before it answered.'), {
    code: 'ECONNRESET',
  });

/** A connection from when it is opened. */
type Opened = {
  /** Whether Postgres has let it in. */
  isLetIn: boolean;
  /** Fails its first query, until that has an answer. */
  fail?: () => void;
};

/** The connections' sockets, to tell when one is gone that the package still takes for open. */
class Sockets {
  private readonly all = new Set<Socket>();
  /** Which host is used, of several in the URL: the first until one lets no connection in. */
  private at = 0;
  /**
   * With several hosts, the connection whose events are being handled. The package does not say which
   * one it is that Postgres has let in, or that it sends a query on.
   */
  readonly current = new AsyncLocalStorage<Opened | undefined>();

  /** As the package does it. It goes on at once, and what it writes waits until this is connected. */
  open({ host, port, path, target_session_attrs: only }: Address) {
    const socket = new Socket();
    const { at } = this;
    const opened: Opened = { isLetIn: false };
    // Also for what the package does next, which with TLS is to make another socket of it.
    if (port.length > 1) this.current.enterWith(opened);
    this.all.add(socket);
    // Not a listener: for TLS, the package takes them all away.
    const emit = socket.emit.bind(socket) as (event: string, ...args: unknown[]) => boolean;
    socket.emit = (event: string, ...args: unknown[]) => {
      if (event === 'close') {
        this.all.delete(socket);
        // One that starts, stops, is full or has vanished lets nobody in, though older connections to
        // it may still work. The package also leaves one that is not of the kind asked for.
        if (at === this.at && (!opened.isLetIn || only)) this.at = (at + 1) % port.length;
      }
      const isHeard = emit(event, ...args);
      // After the package, which fails it by itself in a transaction.
      if (event === 'close') opened.fail?.();
      return isHeard;
    };
    // Postgres never closes only its own side. What is written after that would reach nobody. One that
    // closes without a word is a proxy that has no Postgres. The package would try that again at once
    // and without end, and the query wait for as long. After an error, the query fails.
    socket.once('end', () => socket.destroy(socket.bytesRead > 0 ? undefined : unanswered()));
    // The package reads these for the name in a certificate, and in what it says went wrong.
    Object.assign(socket, { host: host[at], port: port[at] });
    // Not before the package listens to it, which it does within this turn of the event loop.
    setImmediate(() => {
      if (socket.destroyed) return;
      if (path) socket.connect(path);
      else socket.connect(port[at]!, host[at]!);
    });
    return socket;
  }

  /** To be called while the package handles that a connection was let in. */
  letIn() {
    const opened = this.current.getStore();
    if (opened) opened.isLetIn = true;
  }

  /**
   * Hears of each connection that is let in, also of the one that `sql.listen` makes for itself. The
   * package then sets how many tries have failed to 0, right after it has sent the first query.
   */
  noteLetIn(sql: postgres.Sql) {
    const { shared } = sql.options as unknown as { shared: { retries: number } };
    let { retries } = shared;
    Object.defineProperty(shared, 'retries', {
      get: () => retries,
      set: (failed: number) => {
        retries = failed;
        if (failed === 0) this.letIn();
      },
    });
  }

  get closing() {
    return [...this.all].some((socket) => socket.destroyed);
  }

  /** Resolves once those that are gone have said so. That takes until the end of a turn. */
  async closed() {
    // From a timer, for the reason given in `endCutTransactions`.
    while (this.closing) await nextTurn().then(() => pause(0));
  }
}

/**
 * Notes when a query is the first on its connection, and has it fail if that is lost before it has an
 * answer. The package leaves such an error out while there is another host to try.
 */
function watchFirst(query: Query, current: Sockets['current']) {
  const { handler, resolve, reject } = query;
  let { state } = query;
  let first: Opened | undefined;
  const answered = () => {
    if (first) first.fail = undefined;
  };
  // The package sets it as it sends the query.
  Object.defineProperty(query, 'state', {
    get: () => state,
    set: (connection: unknown) => {
      state = connection;
      const opened = current.getStore();
      if (!opened || opened.isLetIn) return;
      first = opened;
      opened.fail = () => query.reject(unanswered());
    },
  });
  // It may be asked while another connection fails, and go out at once on one that is open.
  query.handler = () => current.run(undefined, () => handler(query));
  query.resolve = (result) => {
    answered();
    resolve(result);
  };
  query.reject = (error) => {
    answered();
    reject(error);
  };
}

/**
 * Has a query wait while a connection closes, which it could be given to. And sends it after all when
 * it fails with what Postgres said to another: the package keeps an error that nothing followed before
 * the connection was cut, and fails the first query with it once it has connected again.
 */
function holdWhileClosing(sql: postgres.Sql, sockets: Sockets) {
  /**
   * The connections that have run a query, each of which can have kept one such error. An error for
   * a query that was never sent can also be why Postgres turns a new connection away. Then it soon
   * runs out of these, and the query fails.
   */
  const used = new Set<unknown>();
  const hasSeveralHosts = sql.options.host.length > 1;

  const held = <Result>(asked: Result) => {
    if (!(asked instanceof Promise)) return asked;
    const query = asked as unknown as Query;
    if (hasSeveralHosts) watchFirst(query, sockets.current);
    const { handler, resolve, reject } = query;
    const send = () =>
      sockets.closing ? void sockets.closed().then(() => handler(query)) : handler(query);
    query.handler = send;
    query.resolve = (result) => {
      used.add(query.state);
      resolve(result);
    };
    query.reject = (error) => {
      if (query.state) used.add(query.state);
      else if (error instanceof postgres.PostgresError && used.size > 0) {
        used.delete(used.values().next().value);
        // The package names the first query that it fails with an error. One that was sent before means
        // that the error is an old one, and that this connection was let in.
        if ((error as { query?: string }).query !== undefined) sockets.letIn();
        return send();
      }
      reject(error);
    };
    return asked;
  };
  const unsafe = sql.unsafe.bind(sql);
  // The package's `begin` asks through this too.
  sql.unsafe = ((...args: Parameters<typeof unsafe>) => held(unsafe(...args))) as typeof unsafe;
  sql.notify = (async (channel: string, payload: string) =>
    held(sql`SELECT pg_notify(${channel}, ${payload})`)) as unknown as typeof sql.notify;
  return new Proxy(sql, {
    apply: (target, self, args) =>
      held(Reflect.apply(target as unknown as () => unknown, self, args)),
  });
}

/**
 * What the package's queries have besides being promises. It sends one by calling its `handler`, and
 * its `state` says on which connection once it has.
 */
type Query = {
  handler: (query: Query) => unknown;
  resolve: (result: unknown) => void;
  reject: (error: unknown) => void;
  state: unknown;
};
type Transaction = postgres.TransactionSql;
type Run = (tx: Transaction) => unknown;

/**
 * Sends nothing more in a transaction once its connection is gone. The package would, be it only
 * the `rollback` after a query that failed for that very reason, and then writes to a socket that
 * is no longer there. `begin` itself fails as soon as the connection closes, whatever the
 * transaction does, so one that has nothing left to roll back can be left unanswered.
 */
function endCutTransactions(sql: postgres.Sql, sockets: Sockets) {
  const begin = sql.begin.bind(sql) as (...args: unknown[]) => Promise<unknown>;

  sql.begin = ((...args: unknown[]) => {
    let cut: { error: unknown } | undefined;
    /** Set while it is open whether a query failed because the connection is gone. */
    let doubt: Promise<void> | undefined;
    /** Fails each query that is still without an answer. */
    const waiting = new Set<Query['reject']>();

    // A query can fail a moment before its connection counts as closed: that is known after the
    // turn of the event loop that is under way, and the end of the next. What comes then has to come
    // from a timer. The package sends with `setImmediate`, and a query from one would wait for the
    // next turn. A connection that closes before that never sends again, not even once it is back.
    const failed = () => {
      doubt ??= nextTurn()
        .then(() => nextTurn())
        .then(() => pause(0))
        .then(() => sockets.closed())
        .then(() => {
          doubt = undefined;
        });
    };

    /** Has a query sent only while the connection is there. */
    const watched = <Result>(asked: Result) => {
      // Not a query, but a name or a list to put in one.
      if (!(asked instanceof Promise)) return asked;
      const query = asked as unknown as Query;
      const { handler, resolve, reject } = query;
      query.resolve = (result) => {
        waiting.delete(reject);
        resolve(result);
      };
      query.reject = (error) => {
        waiting.delete(reject);
        failed();
        reject(error);
      };
      const send = () => {
        if (cut) {
          // As the package does with each that it is given: nobody may be waiting for it.
          asked.catch(() => {});
          return reject(cut.error);
        }
        // The package holds some back until others are done, and never answers those after a cut.
        waiting.add(reject);
        handler(query);
      };
      query.handler = () => {
        // Gone while the transaction was busy elsewhere, and no query has failed to say so.
        if (sockets.closing) failed();
        return doubt ? void doubt.then(send) : send();
      };
      return asked;
    };

    const guarded = (tx: Transaction) => {
      const savepoint = tx.savepoint as (...args: unknown[]) => Promise<unknown>;
      const own: Partial<Record<PropertyKey, unknown>> = {
        unsafe: (...args: Parameters<Transaction['unsafe']>) => watched(tx.unsafe(...args)),
        savepoint: async (...args: unknown[]) => {
          const run = args.pop() as Run;
          if (sockets.closing) failed();
          await doubt;
          if (cut) throw cut.error;
          const nested = savepoint(...args, (inner: Transaction) => attempt(run, inner));
          // The package's own queries for it can be what the lost connection fails.
          nested.catch(failed);
          // Its own end is left unanswered after a cut, and the transaction may have to clean up.
          return Promise.race([nested, lost]);
        },
      };
      return new Proxy(tx, {
        apply: (target, self, args) =>
          watched(Reflect.apply(target as unknown as () => unknown, self, args)),
        get: (target, key) => own[key] ?? Reflect.get(target, key),
      });
    };

    const attempt = async (run: Run, tx: Transaction) => {
      try {
        const result = run(guarded(tx));
        return await (Array.isArray(result) ? Promise.all(result) : result);
      } catch (error) {
        failed();
        throw error;
      } finally {
        if (sockets.closing) failed();
        await doubt;
        // What the package would do next is send `commit` or `rollback`.
        if (cut) await new Promise(() => {});
      }
    };

    const run = args.pop() as Run;
    const transaction = begin(...args, (tx: Transaction) => attempt(run, tx));
    // While `run` is still under way, only a lost connection ends the transaction.
    const lost = transaction.then(
      () => new Promise<never>(() => {}),
      (error: unknown) => {
        cut = { error };
        for (const reject of waiting) reject(error);
        waiting.clear();
        throw error;
      },
    );
    lost.catch(() => {});
    return transaction;
  }) as typeof sql.begin;
}

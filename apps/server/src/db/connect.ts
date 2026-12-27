import { setImmediate as nextTurn } from 'node:timers/promises';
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
 * Opens connections to Postgres whose loss fails the queries on them, and nothing else. Two things
 * in the `postgres` package throw where nobody can catch it when a connection is cut, which would
 * stop the server: its own query for the types of arrays, right after it connects, which is turned
 * off here, and a query in a transaction whose connection is gone (`endCutTransactions`).
 *
 * Do not use `sql.reserve()`: without that first query it never answers on a new connection.
 */
export function connect(url: string, options: postgres.Options<Record<string, never>> = {}) {
  const sql = postgres(url, {
    ...options,
    fetch_types: false,
    types: { arrays } as unknown as Record<string, never>,
  }) as postgres.Sql;
  endCutTransactions(sql);
  return sql;
}

/** What the package's queries have besides being promises. It sends one by calling its `handler`. */
type Query = { handler: (query: Query) => unknown; reject: (error: unknown) => void };
type Transaction = postgres.TransactionSql;
type Run = (tx: Transaction) => unknown;

/**
 * Sends nothing more in a transaction once its connection is gone. The package would, be it only
 * the `rollback` after a query that failed for that very reason, and then writes to a socket that
 * is no longer there. `begin` itself fails as soon as the connection closes, whatever the
 * transaction does, so one that has nothing left to roll back can be left unanswered.
 */
function endCutTransactions(sql: postgres.Sql) {
  const begin = sql.begin.bind(sql) as (...args: unknown[]) => Promise<unknown>;

  sql.begin = ((...args: unknown[]) => {
    let cut: { error: unknown } | undefined;
    /** Set while it is open whether a query failed because the connection is gone. */
    let doubt: Promise<void> | undefined;

    // A query can fail a moment before its connection counts as closed: that is known after the
    // turn of the event loop that is under way, and the end of the next.
    const failed = () => {
      doubt ??= nextTurn()
        .then(() => nextTurn())
        .then(() => {
          doubt = undefined;
        });
    };

    /** Has a query sent only while the connection is there. */
    const watched = <Result>(asked: Result) => {
      // Not a query, but a name or a list to put in one.
      if (!(asked instanceof Promise)) return asked;
      const query = asked as unknown as Query;
      const { handler, reject } = query;
      query.reject = (error) => {
        failed();
        reject(error);
      };
      const send = () => (cut ? reject(cut.error) : handler(query));
      query.handler = () => (doubt ? void doubt.then(send) : send());
      return asked;
    };

    const guarded = (tx: Transaction) => {
      const savepoint = tx.savepoint as (...args: unknown[]) => Promise<unknown>;
      const own: Partial<Record<PropertyKey, unknown>> = {
        unsafe: (...args: Parameters<Transaction['unsafe']>) => watched(tx.unsafe(...args)),
        savepoint: async (...args: unknown[]) => {
          const run = args.pop() as Run;
          await doubt;
          if (cut) throw cut.error;
          // Its own end is left unanswered after a cut, and the transaction may have to clean up.
          return Promise.race([
            savepoint(...args, (inner: Transaction) => attempt(run, inner)),
            lost,
          ]);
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
        throw error;
      },
    );
    lost.catch(() => {});
    return transaction;
  }) as typeof sql.begin;
}

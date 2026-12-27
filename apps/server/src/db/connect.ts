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
  serialize: (list: unknown) =>
    Array.isArray(list)
      ? `{${list
          .map((item) =>
            item === null ? 'NULL' : `"${String(item).replace(/["\\]/g, (char) => `\\${char}`)}"`,
          )
          .join()}}`
      : list,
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

/**
 * Sends nothing more in a transaction once its connection is gone. The package would, be it only
 * the `rollback` after a query that failed for that very reason, and then writes to a socket that
 * is no longer there. `begin` itself fails as soon as the connection closes, whatever the
 * transaction does, so one that has nothing left to roll back can be left unanswered.
 */
function endCutTransactions(sql: postgres.Sql) {
  type Transaction = postgres.TransactionSql;
  type Run = (tx: Transaction) => unknown;
  const begin = sql.begin.bind(sql) as (...args: unknown[]) => Promise<unknown>;

  sql.begin = ((...args: unknown[]) => {
    let cut: { error: unknown } | undefined;

    /** The transaction, or a savepoint in it, for `run`: it fails what is asked after the cut. */
    const guarded = (tx: Transaction) => {
      const unlessCut =
        <Args extends unknown[], Result>(ask: (...args: Args) => Result) =>
        (...args: Args) => {
          if (cut) throw cut.error;
          return ask(...args);
        };
      const savepoint = tx.savepoint as (...args: unknown[]) => Promise<unknown>;
      const own: Partial<Record<PropertyKey, unknown>> = {
        unsafe: unlessCut(tx.unsafe),
        savepoint: unlessCut((...args: unknown[]) => {
          const run = args.pop() as Run;
          return savepoint(...args, (inner: Transaction) => attempt(run, inner));
        }),
      };
      return new Proxy(tx, {
        apply: (target, self, args) =>
          unlessCut(() => Reflect.apply(target as unknown as () => unknown, self, args))(),
        get: (target, key) => own[key] ?? Reflect.get(target, key),
      });
    };

    const attempt = async (run: Run, tx: Transaction) => {
      try {
        const result = run(guarded(tx));
        return await (Array.isArray(result) ? Promise.all(result) : result);
      } catch (error) {
        // A query can fail a moment before its connection counts as closed: that is known after
        // the turn of the event loop that is under way, and the end of the next.
        await nextTurn();
        await nextTurn();
        throw error;
      } finally {
        // What the package would do next is send `commit` or `rollback`.
        if (cut) await new Promise(() => {});
      }
    };

    const run = args.pop() as Run;
    const transaction = begin(...args, (tx: Transaction) => attempt(run, tx));
    // While `run` is still under way, only a lost connection ends the transaction.
    transaction.catch((error: unknown) => {
      cut = { error };
    });
    return transaction;
  }) as typeof sql.begin;
}

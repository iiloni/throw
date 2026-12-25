import type { Sql } from 'postgres';
import { SHAPES } from '../routes/shapes';

/** A table waits at most this long for whoever is using it, so the server always starts. */
const LOCK_TIMEOUT_MS = 2000;

/** The tables Electric follows: each shape's own, and those its filter's subqueries read. */
export function syncedTables(shapes: Record<string, { table: string; where: string }> = SHAPES) {
  const tables = Object.values(shapes).flatMap(({ table, where }) => [
    table,
    ...[...where.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi)].map((match) => match[1]!),
  ]);
  return [...new Set(tables)].sort();
}

/**
 * Sets `REPLICA IDENTITY FULL` on every synced table that lacks it, before the server takes
 * requests.
 *
 * Electric needs it and would set it when a table's first shape opens, in a transaction that
 * already holds a `SHARE` lock on the table. A write that has read the table and goes on to
 * write it deadlocks with that, and Postgres cancels the write (THR-315). For a table that has
 * it, Electric takes only the `SHARE` lock, which a write at most waits for.
 *
 * Here each table is a transaction of its own that takes one lock, so it cannot deadlock. This
 * runs after the migrations at every start, not as one, so a table synced later needs nothing more.
 * A failure is only reported: Electric then sets the table up itself, as described above.
 */
export async function setReplicaIdentities(sql: Sql, tables = syncedTables()) {
  try {
    const missing = await sql<{ name: string }[]>`
      SELECT oid::regclass::text AS name FROM pg_class
      WHERE oid IN (SELECT to_regclass(name) FROM unnest(${tables}::text[]) AS name)
        AND relreplident <> 'f'
      ORDER BY 1`;
    for (const { name } of missing) {
      try {
        await sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL lock_timeout = ${LOCK_TIMEOUT_MS}`);
          // `regclass` has quoted the name where it needs it.
          await tx.unsafe(`ALTER TABLE ${name} REPLICA IDENTITY FULL`);
        });
      } catch (error) {
        console.error(`Could not prepare ${name} for syncing. Electric will do it.`, error);
      }
    }
  } catch (error) {
    console.error('Could not prepare the synced tables. Electric will do it.', error);
  }
}

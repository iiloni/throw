import type { TxidResponse } from '@throw/shared';
import { type SQL, sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import type { Transaction } from '../db/client';

/**
 * Selects the transaction that last wrote a row, as `appliedTxid` names it (`txidResponseSchema`).
 * It is a number that Electric streams only if the row was written by the transaction itself and
 * not in a savepoint, which has a number of its own: never nest `tx.transaction` around a write to
 * a synced row or to an activity log. In a shape filtered by `user_id` alone, a write that changes
 * no synced column takes the row over too, though it never streams. After a restore it is the
 * restore's, which the new snapshot has.
 */
export const lastWriter = (table: PgTable) => sql<number>`${table}.xmin::text`.mapWith(Number);

/**
 * The answer to a change that a row already has, which names who wrote the row last. The caller has
 * checked that the user reaches the row.
 */
export async function appliedIn(
  tx: Transaction,
  table: PgTable,
  row: SQL | undefined,
): Promise<TxidResponse> {
  const [found] = await tx
    .select({ appliedTxid: lastWriter(table) })
    .from(table)
    .where(row);
  return { txid: null, ...found };
}

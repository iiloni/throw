import { and, count, eq, inArray, sql } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import { webhookDeliveries, webhookQuietModes, webhooks } from '../db/schema';
import { lockQuietWindows, WEBHOOK_CHANNEL } from './enqueue';

export type Owner = { userId: string; workspaceId: string };

export const isOwners = ({ userId, workspaceId }: Owner) =>
  and(eq(webhookQuietModes.userId, userId), eq(webhookQuietModes.workspaceId, workspaceId));

/**
 * The user's quiet mode in a workspace, and how many of their webhooks there are on: the app
 * offers the toggle only when there is something to pause, or quiet mode to end.
 */
export async function quietModeState(queryable: Db | Transaction, owner: Owner) {
  const [mode] = await queryable
    .select({ since: webhookQuietModes.since })
    .from(webhookQuietModes)
    .where(isOwners(owner));
  const [enabled] = await queryable
    .select({ count: count() })
    .from(webhooks)
    .where(
      and(
        eq(webhooks.userId, owner.userId),
        eq(webhooks.workspaceId, owner.workspaceId),
        eq(webhooks.enabled, true),
      ),
    );
  return {
    workspaceId: owner.workspaceId,
    quiet: mode !== undefined,
    since: mode?.since.toISOString() ?? null,
    enabledWebhooks: enabled?.count ?? 0,
  };
}

/**
 * Turns quiet mode on or off for the user's webhooks in a workspace (ADR 0015). Under the
 * workspace's webhook lock, like every write that folds or schedules waiting deliveries, so a
 * change queued meanwhile sees quiet mode either before or after the toggle, never between.
 *
 * Turning it on changes no delivery: the worker skips a paused webhook's deliveries, retries
 * included, and changes fold into what is waiting. Turning it off sends at once whatever has a
 * net change waiting, whatever its window, since the person has said they are done. Deliveries
 * held because nothing is left to say (an undone edit, a blank new task) stay held. Answers
 * whether anything changed.
 */
export async function setQuietMode(tx: Transaction, owner: Owner, quiet: boolean) {
  await lockQuietWindows(tx, owner.workspaceId);
  if (quiet) {
    const inserted = await tx
      .insert(webhookQuietModes)
      .values(owner)
      .onConflictDoNothing()
      .returning({ since: webhookQuietModes.since });
    return inserted.length > 0;
  }
  const ended = await tx
    .delete(webhookQuietModes)
    .where(isOwners(owner))
    .returning({ since: webhookQuietModes.since });
  if (!ended.length) return false;
  await tx
    .update(webhookDeliveries)
    .set({ nextAttemptAt: sql`clock_timestamp()` })
    .where(
      and(
        inArray(
          webhookDeliveries.webhookId,
          tx
            .select({ id: webhooks.id })
            .from(webhooks)
            .where(
              and(eq(webhooks.userId, owner.userId), eq(webhooks.workspaceId, owner.workspaceId)),
            ),
        ),
        eq(webhookDeliveries.status, 'pending'),
        eq(webhookDeliveries.attempts, 0),
      ),
    );
  // Retries kept their schedule, but the worker left them out of its next wake-up while paused.
  await tx.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`);
  return true;
}

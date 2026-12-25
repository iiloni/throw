import { and, isNotNull, lt, lte, sql } from 'drizzle-orm';
import { withLiveDatabase } from '../backups/service';
import { db } from '../db/client';
import { taskNotifications as notifications } from '../db/schema';
import { env } from '../env';

export async function pruneNotifications() {
  await withLiveDatabase(async () => {
    // In a transaction so that `db/walNudge.ts` checks that it reaches Electric.
    await db.transaction((tx) =>
      tx
        .delete(notifications)
        .where(
          and(
            isNotNull(notifications.readAt),
            lte(notifications.lastEventAt, notifications.readAt),
            lt(notifications.readAt, sql`now() - interval '30 days'`),
          ),
        ),
    );
  });
}

export function startNotificationPruner() {
  let running: Promise<void> | undefined;
  function tick() {
    if (running) return;
    running = pruneNotifications()
      .catch((error: unknown) => console.error('Could not prune read notifications', error))
      .finally(() => {
        running = undefined;
      });
  }
  const timer = env.NODE_ENV === 'test' ? undefined : setInterval(tick, 60 * 60 * 1000).unref();
  if (timer) tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

import type { PushMessage, PushSubscriptionInput } from '@throw/shared';
import { and, desc, eq, notInArray } from 'drizzle-orm';
import { db } from '../db/client';
import { pushKeys, pushSubscriptions, user } from '../db/schema';
import { env } from '../env';
import { generateVapidKeys, sendPush, type VapidKeys } from './webPush';

const KEY_ID = 'vapid';
/**
 * How many browsers one user is notified on. Every reminder is a request to each of them,
 * so without a limit a user could have the server make any number of requests per ring.
 */
const MAX_SUBSCRIPTIONS = 20;

/** This server's push identity, made the first time it is asked for. */
export async function vapidKeys(): Promise<VapidKeys> {
  const [existing] = await db.select().from(pushKeys).where(eq(pushKeys.id, KEY_ID));
  if (existing) return existing;
  // Two requests racing to make the first pair both read back whichever one landed.
  await db
    .insert(pushKeys)
    .values({ id: KEY_ID, ...generateVapidKeys() })
    .onConflictDoNothing();
  const [row] = await db.select().from(pushKeys).where(eq(pushKeys.id, KEY_ID));
  if (!row) throw new Error('Could not read the push keys');
  return row;
}

/**
 * Who a push service can write to about this server. Apple refuses tokens whose contact is
 * not a real-looking address, so an HTTP development server falls back to a mailbox.
 */
function contact() {
  const url = new URL(env.BETTER_AUTH_URL);
  return url.protocol === 'https:' ? url.origin : 'mailto:throw@example.com';
}

export async function saveSubscription(userId: string, subscription: PushSubscriptionInput) {
  const values = {
    endpoint: subscription.endpoint,
    userId,
    p256dh: subscription.keys.p256dh,
    auth: subscription.keys.auth,
  };
  await db.transaction(async (tx) => {
    // Per-account registration and pruning must agree on the newest twenty endpoints.
    await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for('no key update');
    await tx
      .insert(pushSubscriptions)
      .values(values)
      .onConflictDoUpdate({
        target: [pushSubscriptions.endpoint, pushSubscriptions.userId],
        set: { p256dh: values.p256dh, auth: values.auth, updatedAt: new Date() },
      });
    // The newest are kept; the oldest is the browser least likely still in use.
    const kept = tx
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.userId, userId))
      .orderBy(desc(pushSubscriptions.updatedAt), desc(pushSubscriptions.endpoint))
      .limit(MAX_SUBSCRIPTIONS);
    await tx
      .delete(pushSubscriptions)
      .where(
        and(eq(pushSubscriptions.userId, userId), notInArray(pushSubscriptions.endpoint, kept)),
      );
  });
}

export async function removeSubscription(userId: string, endpoint: string) {
  await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}

/**
 * Sends a message to a user's browsers (or to one of them), dropping the subscriptions
 * their push service no longer knows. Returns how many took it.
 */
export async function notifyUser(userId: string, message: PushMessage, endpoint?: string) {
  const targets = await db
    .select()
    .from(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.userId, userId),
        endpoint ? eq(pushSubscriptions.endpoint, endpoint) : undefined,
      ),
    );
  if (targets.length === 0) return 0;
  const keys = await vapidKeys();
  // The browser may hold several accounts; the message says whose task this is.
  const payload = Buffer.from(JSON.stringify({ ...message, userId } satisfies PushMessage));
  const results = await Promise.all(
    targets.map(async (target) => {
      try {
        const result = await sendPush(target, payload, keys, contact());
        if (result === 'gone') {
          // Only this user's row: each account on the browser learns of it for itself.
          await db
            .delete(pushSubscriptions)
            .where(
              and(
                eq(pushSubscriptions.userId, target.userId),
                eq(pushSubscriptions.endpoint, target.endpoint),
                eq(pushSubscriptions.p256dh, target.p256dh),
                eq(pushSubscriptions.auth, target.auth),
              ),
            );
        }
        return result === 'sent';
      } catch (error) {
        console.error(
          `Could not send a notification through ${new URL(target.endpoint).host}`,
          error,
        );
        return false;
      }
    }),
  );
  return results.filter(Boolean).length;
}

import { randomUUID } from 'node:crypto';
import {
  type ActivityPush,
  activityPushSchema,
  activityPushTag,
  type NotificationKind,
} from '@throw/shared';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { withLiveDatabase } from '../backups/service';
import { sql as client, type Transaction } from '../db/client';
import { notifyUser } from '../push';
import { MAX_PUSH_PAYLOAD } from '../push/webPush';

/**
 * Activity pushes (ADR 0023) leave a write's transaction as `NOTIFY` payloads, which Postgres
 * delivers only once it commits and drops with a rollback. The listener below sends them, so
 * no push service is ever waited on while rows are locked, and a write that failed rings nothing.
 */
export const ACTIVITY_PUSH_CHANNEL = 'throw_activity_push';

const queuedSchema = z.object({ userId: z.string(), message: activityPushSchema });
export type QueuedPush = z.infer<typeof queuedSchema>;

/**
 * Queues pushes to send once the transaction commits. One a push service could not take is
 * left out rather than sent to `NOTIFY`, whose 8000-byte limit would fail the write itself.
 */
export async function queueActivityPushes(tx: Transaction, pushes: readonly QueuedPush[]) {
  const payloads = pushes
    .map((push) => JSON.stringify(push))
    .filter((payload) => Buffer.byteLength(payload) <= MAX_PUSH_PAYLOAD)
    .map((payload) => sql`${payload}`);
  if (!payloads.length) return;
  await tx.execute(
    sql`SELECT pg_notify(${ACTIVITY_PUSH_CHANNEL}, payload)
      FROM unnest(ARRAY[${sql.join(payloads, sql`, `)}]::text[]) AS payload`,
  );
}

/** A commit's notifications arrive together; they are gathered this long before sending. */
export const GATHER_MS = 250;
/** How long a stop waits for Postgres to hand over the last ones. */
const LAST_CALL_MS = 1000;
/**
 * Most tasks one burst rings for each reader. An agent moving thirty tasks at once sends a
 * notification for the first few and one more for the rest, not thirty.
 */
export const BURST_LIMIT = 4;

// A mention or a reply is about the reader; anything later in a burst does not hide it.
const rank = (kind: NotificationKind | null) => (kind === 'mention' || kind === 'reply' ? 0 : 1);

/** One reader's pushes from a burst: the most telling per task, the overflow in one more. */
export function gatherPushes(pushes: readonly QueuedPush[]): QueuedPush[] {
  const byReader = new Map<string, Map<string, ActivityPush>>();
  for (const { userId, message } of pushes) {
    if (!message.taskId) continue;
    const tasks = byReader.get(userId) ?? new Map<string, ActivityPush>();
    byReader.set(userId, tasks);
    const kept = tasks.get(message.taskId);
    if (kept && rank(kept.notificationKind) < rank(message.notificationKind)) continue;
    // Re-inserted, so tasks keep the order of their latest event.
    tasks.delete(message.taskId);
    tasks.set(message.taskId, message);
  }
  return [...byReader].flatMap(([userId, tasks]) => {
    const latest = [...tasks.values()];
    // Mentions and replies go last, so an overflow folds the other tasks first.
    const all = [
      ...latest.filter((message) => rank(message.notificationKind) === 1),
      ...latest.filter((message) => rank(message.notificationKind) === 0),
    ];
    const sent = all.length > BURST_LIMIT ? all.slice(-(BURST_LIMIT - 1)) : all;
    const rest = all.slice(0, all.length - sent.length);
    const shown = sent.map((message) => ({ userId, message }));
    const first = rest[0];
    if (!first) return shown;
    const more: ActivityPush = {
      type: 'activity',
      taskId: null,
      title: `${rest.length} more tasks changed`,
      body: rest
        .map((message) => message.taskKey)
        .filter(Boolean)
        .slice(0, 6)
        .join(', '),
      workspaceId: first.workspaceId,
      projectId: null,
      taskKey: null,
      notificationKind: null,
      tag: activityPushTag(userId, null),
    };
    return [{ userId, message: more }, ...shown];
  });
}

/**
 * Sends committed activity pushes. Fire and forget: a push service that fails or never answers
 * is logged, and the write it followed has long since been applied.
 */
export function startActivityPush({
  send = notifyUser,
  gatherMs = GATHER_MS,
}: {
  send?: (userId: string, message: ActivityPush) => Promise<unknown>;
  gatherMs?: number;
} = {}) {
  let waiting: QueuedPush[] = [];
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let unlisten: (() => Promise<void>) | undefined;
  const sending = new Set<Promise<unknown>>();
  const lastCall = randomUUID();
  let onLastCall = () => {};

  function flush() {
    timer = undefined;
    const batch = gatherPushes(waiting);
    waiting = [];
    for (const { userId, message } of batch) {
      // A restore waits for these, and none starts while it replaces the database (ADR 0011).
      const sent = withLiveDatabase(() => send(userId, message))
        .catch((error: unknown) => console.error('Could not deliver an activity push.', error))
        .finally(() => sending.delete(sent));
      sending.add(sent);
    }
  }

  function receive(payload: string) {
    if (stopped) return;
    if (payload === lastCall) return onLastCall();
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return;
    }
    const push = queuedSchema.safeParse(parsed);
    if (!push.success) return;
    waiting.push(push.data);
    timer ??= setTimeout(flush, gatherMs);
  }

  const listening = client
    .listen(ACTIVITY_PUSH_CHANNEL, receive)
    .then((listener) => {
      unlisten = listener.unlisten;
      if (stopped) void unlisten();
    })
    .catch((error: unknown) => console.error('Activity pushes could not listen', error));

  return {
    /** Resolves once the listener is in place. */
    ready: listening,
    async stop() {
      await listening;
      // Postgres hands these over in the order of their commits, so once this one is here, so are
      // those of all writes that were answered before.
      if (unlisten)
        await new Promise<void>((resolve) => {
          const giveUp = setTimeout(resolve, LAST_CALL_MS);
          onLastCall = () => {
            clearTimeout(giveUp);
            resolve();
          };
          client.notify(ACTIVITY_PUSH_CHANNEL, lastCall).catch(() => onLastCall());
        });
      stopped = true;
      clearTimeout(timer);
      if (waiting.length) flush();
      await unlisten?.();
      await Promise.allSettled(sending);
    },
  };
}

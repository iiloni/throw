import type { Comment } from '@throw/shared';
import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { getServerUrl } from './serverUrl';
import { preferenceSnapshot, watchPreferences, writePreference } from './storage';

/**
 * How far this account has read each task's comments, on this device. A server with the
 * `commentReads` capability also keeps each task's read time for all the account's devices
 * (`commentReads.ts`, THR-240); this record still says where the device's reading started, and
 * is all there is against an older server.
 *
 * `since` is when the device first kept the record: every comment dated before it counts as
 * read, so a first visit does not light up the whole board. `tasks` holds, per task, the newest
 * comment time (the server's clock) shown in its Comments tab. Times are epoch milliseconds.
 */
const seenSchema = z.object({
  since: z.number(),
  tasks: z.record(z.string(), z.number()),
});
export type CommentsSeen = z.infer<typeof seenSchema>;

/** Tasks remembered before the oldest are folded into `since`. */
export const SEEN_TASK_LIMIT = 2000;

/**
 * The record's storage key: per server and account (ADR 0016), as other per-account notices
 * are, so two accounts on one device read separately.
 */
export function commentsSeenKey(userId: string | null) {
  return userId ? `throw-comments-seen:${getServerUrl()}:${userId}` : null;
}

function parse(raw: string | null): CommentsSeen | null {
  if (raw === null) return null;
  try {
    const parsed = seenSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readCommentsSeen(key: string): CommentsSeen | null {
  return parse(preferenceSnapshot(key));
}

/**
 * When a task's comments were last read up to, by `seen` and the read times synced from the
 * account's devices (epoch milliseconds by task), whichever is later.
 */
export function seenAt(seen: CommentsSeen, taskId: string, reads?: ReadonlyMap<string, number>) {
  return Math.max(seen.since, seen.tasks[taskId] ?? 0, reads?.get(taskId) ?? 0);
}

/**
 * `seen` with a task read up to `at`; the same object when that changes nothing. Past the
 * limit, the oldest tasks are dropped and `since` rises to the newest of them, which may count
 * a long-unvisited task's comments from before then as read: nothing is lit up by dropping.
 */
export function withTaskSeen(seen: CommentsSeen, taskId: string, at: number): CommentsSeen {
  if (!Number.isFinite(at) || seenAt(seen, taskId) >= at) return seen;
  const tasks: Record<string, number> = { ...seen.tasks, [taskId]: at };
  let since = seen.since;
  const kept = Object.entries(tasks).filter(([, value]) => value > since);
  if (kept.length > SEEN_TASK_LIMIT) {
    kept.sort((a, b) => b[1] - a[1]);
    const dropped = kept.splice(SEEN_TASK_LIMIT);
    since = Math.max(since, ...dropped.map(([, value]) => value));
  }
  return { since, tasks: Object.fromEntries(kept.filter(([, value]) => value > since)) };
}

/** Starts the record, if there is none, from now. */
export function seedCommentsSeen(key: string, now = Date.now()) {
  if (readCommentsSeen(key)) return;
  writePreference(key, { since: now, tasks: {} } satisfies CommentsSeen);
}

/** Records a task's comments as read up to `at` (a comment's server time). */
export function markCommentsSeen(key: string, taskId: string, at: number) {
  const stored = readCommentsSeen(key);
  const seen = stored ?? { since: Date.now(), tasks: {} };
  const next = withTaskSeen(seen, taskId, at);
  if (next !== stored) writePreference(key, next);
}

/**
 * The record, kept up to date across components and tabs. Until it exists it is null, which
 * reads as nothing new; the first read starts it.
 */
export function useCommentsSeen(key: string | null): CommentsSeen | null {
  const raw = useSyncExternalStore(watchPreferences, () => (key ? preferenceSnapshot(key) : null));
  const seen = useMemo(() => parse(raw), [raw]);
  useEffect(() => {
    if (key && !seen) seedCommentsSeen(key);
  }, [key, seen]);
  return seen;
}

/** The newest server time among comments, which reading them marks as seen. */
export function newestCommentAt(comments: Iterable<Pick<Comment, 'createdAt'>>) {
  let newest = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    if (comment.createdAt !== null) newest = Math.max(newest, Date.parse(comment.createdAt));
  }
  return newest;
}

/**
 * Marks a task's comments read while they are on screen, including any that arrive meanwhile,
 * so its card's mark goes quiet.
 */
export function useMarkCommentsSeen(
  key: string | null,
  taskId: string,
  comments: Iterable<Pick<Comment, 'createdAt'>>,
  shown: boolean,
) {
  const newest = shown ? newestCommentAt(comments) : Number.NEGATIVE_INFINITY;
  useEffect(() => {
    if (key && Number.isFinite(newest)) markCommentsSeen(key, taskId, newest);
  }, [key, taskId, newest]);
}

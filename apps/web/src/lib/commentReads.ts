import { type Comment, MAX_COMMENT_READS } from '@throw/shared';
import { useEffect } from 'react';
import { z } from 'zod';
import {
  commentReadsCollection,
  signedInUserId,
  tasksCollection,
  useCommentReads,
  write,
} from './collections';
import {
  type CommentsSeen,
  commentsSeenKey,
  newestCommentAt,
  readCommentsSeen,
  useCommentsSeen,
  useMarkCommentsSeen,
} from './commentsSeen';
import { commentReadsSupported, useCommentReadsSupport } from './compatibility';
import { getServerUrl } from './serverUrl';
import { readPreference, writePreference } from './storage';
import { useSyncStatus } from './syncStatus';

/**
 * Comment read state across the user's devices (THR-240). Each device still keeps its own
 * record (`commentsSeen.ts`), which says where its reading started (`since`) and works with
 * an older server; a server that keeps read state also syncs each task's read time to every
 * device. A task counts as read up to the later of the two, so reading it anywhere quiets its
 * card everywhere, and no device lights up comments it already counted as read.
 */

/** The tasks that need writing, from `wanted` (task to epoch ms), and their workspaces. */
function unsentReads(wanted: Iterable<[string, number]>) {
  const rows: { taskId: string; workspaceId: string; readAt: string; exists: boolean }[] = [];
  for (const [taskId, at] of wanted) {
    if (!Number.isFinite(at)) continue;
    const existing = commentReadsCollection.get(taskId);
    if (existing && Date.parse(existing.readAt) >= at) continue;
    const task = tasksCollection.get(taskId);
    if (!task) continue;
    rows.push({
      taskId,
      workspaceId: task.workspaceId,
      readAt: new Date(at).toISOString(),
      exists: existing !== undefined,
    });
  }
  return rows;
}

/** Writes tasks' read times through the outbox, in one request. */
function writeReads(rows: ReturnType<typeof unsentReads>) {
  if (rows.length === 0 || !signedInUserId) return;
  const userId = signedInUserId;
  return write(
    () => {
      for (const { taskId, workspaceId, readAt, exists } of rows) {
        if (exists) {
          commentReadsCollection.update(taskId, (draft) => {
            draft.readAt = readAt;
          });
        } else {
          commentReadsCollection.insert({ taskId, workspaceId, userId, readAt });
        }
      }
    },
    { quiet: true },
  ).isPersisted.promise;
}

const pendingReads = new Set<Promise<unknown>>();

/** Records a task's comments as read up to `at` (a comment's server time) on every device. */
export function markCommentsRead(taskId: string, at: number) {
  if (!commentReadsSupported()) return;
  try {
    const pending = writeReads(unsentReads([[taskId, at]]));
    if (pending) {
      pendingReads.add(pending);
      const settled = () => pendingReads.delete(pending);
      void pending.then(settled, settled);
    }
  } catch {
    // A read mark is passive and the device already has its own record.
  }
}

/**
 * Marks a task's comments read while they are on screen, on this device and, where the server
 * keeps read state, on the user's others.
 */
export function useMarkCommentsRead(
  userId: string | null,
  taskId: string,
  comments: Iterable<Pick<Comment, 'createdAt'>>,
  shown: boolean,
) {
  const list = [...comments];
  useMarkCommentsSeen(commentsSeenKey(userId), taskId, list, shown);
  const newest = shown ? newestCommentAt(list) : Number.NEGATIVE_INFINITY;
  const supported = useCommentReadsSupport();
  const { offline, sharedTab, signedOut } = useSyncStatus();
  const canWrite = !signedOut && (!offline || !sharedTab);
  useEffect(() => {
    if (supported && canWrite && Number.isFinite(newest)) markCommentsRead(taskId, newest);
  }, [supported, canWrite, taskId, newest]);
}

const syncedKey = (userId: string) => `throw-comments-seen-synced:${getServerUrl()}:${userId}`;
const sharing = new Set<string>();

/**
 * Sends what this device read before its server kept read state, once per server and account,
 * so the user's other devices count it too. Waits for the device's tasks and synced reads, so
 * it writes only what moves a task forward.
 */
export async function shareCommentsSeen(userId: string) {
  if (userId !== signedInUserId || !commentReadsSupported()) return;
  const key = commentsSeenKey(userId);
  const done = syncedKey(userId);
  if (!key || sharing.has(done) || readPreference(done, z.boolean(), false)) return;
  sharing.add(done);
  try {
    await Promise.all([tasksCollection.preload(), commentReadsCollection.preload()]);
    // A read shown optimistically may still fail. Let it settle before counting it as shared.
    while (pendingReads.size > 0) await Promise.allSettled(pendingReads);
    if (!commentReadsSupported()) return;
    const seen: CommentsSeen | null = readCommentsSeen(key);
    const rows = seen ? unsentReads(Object.entries(seen.tasks)) : [];
    await writeReads(rows.slice(0, MAX_COMMENT_READS));
    writePreference(done, true);
  } catch {
    // A failed write leaves the record available for the next attempt.
  } finally {
    sharing.delete(done);
  }
}

/**
 * The record and synced reads a board counts unread comments from. Where the server keeps
 * read state, this device's earlier reads are shared with the others once.
 */
export function useCommentReadState(userId: string | null) {
  const seen = useCommentsSeen(commentsSeenKey(userId));
  const reads = useCommentReads();
  const supported = useCommentReadsSupport();
  const { offline, signedOut } = useSyncStatus();
  useEffect(() => {
    if (supported && userId && seen && !offline && !signedOut) void shareCommentsSeen(userId);
  }, [supported, userId, seen, offline, signedOut]);
  return { seen, reads: supported ? reads : undefined };
}

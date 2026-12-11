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

/** Writes tasks' read times through the outbox, in one request; false when it could not. */
function writeReads(rows: ReturnType<typeof unsentReads>) {
  if (rows.length === 0 || !signedInUserId) return true;
  const userId = signedInUserId;
  try {
    write(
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
    );
    return true;
  } catch {
    // Signing out, or the row arrived between the check and the write: the next read retries.
    return false;
  }
}

/** Records a task's comments as read up to `at` (a comment's server time) on every device. */
export function markCommentsRead(taskId: string, at: number) {
  if (!commentReadsSupported()) return;
  writeReads(unsentReads([[taskId, at]]));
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
  useEffect(() => {
    if (supported && Number.isFinite(newest)) markCommentsRead(taskId, newest);
  }, [supported, taskId, newest]);
}

const syncedKey = (userId: string) => `throw-comments-seen-synced:${getServerUrl()}:${userId}`;
const sharing = new Set<string>();

/**
 * Sends what this device read before its server kept read state, once per server and account,
 * so the user's other devices count it too. Waits for the device's tasks and synced reads, so
 * it writes only what moves a task forward.
 */
export async function shareCommentsSeen(userId: string) {
  const key = commentsSeenKey(userId);
  const done = syncedKey(userId);
  if (!key || sharing.has(done) || readPreference(done, z.boolean(), false)) return;
  sharing.add(done);
  try {
    await Promise.all([
      tasksCollection.toArrayWhenReady(),
      commentReadsCollection.toArrayWhenReady(),
    ]);
    const seen: CommentsSeen | null = readCommentsSeen(key);
    const rows = seen ? unsentReads(Object.entries(seen.tasks)) : [];
    if (!commentReadsSupported() || !writeReads(rows.slice(0, MAX_COMMENT_READS))) return;
    writePreference(done, true);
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
  useEffect(() => {
    if (supported && userId && seen) void shareCommentsSeen(userId);
  }, [supported, userId, seen]);
  return { seen, reads };
}

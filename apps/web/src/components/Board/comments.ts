import type { Comment } from '@throw/shared';
import { createContext, useContext } from 'react';
import { type CommentsSeen, seenAt } from '@/lib/commentsSeen';

/** How many comments a task has, and how many of them its reader has not seen. */
export type TaskCommentCount = { total: number; unread: number };

/**
 * Each task's comment count, as the real boards supply it from the synced comments. The
 * prototype has none, so its cards show no mark.
 */
export const TaskCommentsContext = createContext<ReadonlyMap<string, TaskCommentCount> | null>(
  null,
);

export function useTaskComments(taskId: string): TaskCommentCount | null {
  return useContext(TaskCommentsContext)?.get(taskId) ?? null;
}

type CountedComment = Pick<Comment, 'taskId' | 'userId' | 'viaTokenName' | 'createdAt'>;

/**
 * Whether a comment is news to `userId`: someone else's, or an agent's through one of their
 * own tokens, dated after the task was last read. A comment still on its way from this device
 * has no time, and is the reader's own.
 */
export function isUnreadComment(comment: CountedComment, userId: string | null, readUpTo: number) {
  if (comment.createdAt === null) return false;
  if (comment.userId === userId && !comment.viaTokenName) return false;
  return Date.parse(comment.createdAt) > readUpTo;
}

/**
 * Each commented task's count; without a `seen` record yet, nothing is unread. `reads` are the
 * read times synced from the user's devices (THR-240), which count as well.
 */
export function commentCountsByTask(
  comments: Iterable<CountedComment>,
  userId: string | null,
  seen: CommentsSeen | null,
  reads?: ReadonlyMap<string, number>,
) {
  const counts = new Map<string, TaskCommentCount>();
  for (const comment of comments) {
    let count = counts.get(comment.taskId);
    if (!count) {
      count = { total: 0, unread: 0 };
      counts.set(comment.taskId, count);
    }
    count.total += 1;
    if (seen && isUnreadComment(comment, userId, seenAt(seen, comment.taskId, reads)))
      count.unread += 1;
  }
  return counts;
}

/** What the card's comment mark says aloud. */
export function commentMarkLabel({ total, unread }: TaskCommentCount) {
  const count = total === 1 ? '1 comment' : `${total} comments`;
  return unread > 0 ? `${count}, ${unread} new` : count;
}

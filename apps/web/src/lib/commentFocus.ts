/** What a timeline listens for when a comment is asked for while its task is already open. */
export const FOCUS_COMMENT_EVENT = 'throw:focus-comment';
/** How long a comment asked for waits for its task to open before it is let go. */
const FOCUS_COMMENT_FOR = 60_000;

let pending: { taskId: string; commentId: string; at: number } | null = null;

/**
 * Shows a comment in its task, as a tapped activity notification asks (ADR 0023): the task's
 * timeline turns to Comments, now or once the task opens, and brings the comment into view
 * once it has synced.
 */
export function focusComment(taskId: string, commentId: string) {
  pending = { taskId, commentId, at: Date.now() };
  window.dispatchEvent(new CustomEvent(FOCUS_COMMENT_EVENT));
}

/** Whether a comment is waiting to be shown in this task, without taking it. */
export function hasPendingComment(taskId: string, now = Date.now()) {
  return pending !== null && pending.taskId === taskId && now - pending.at < FOCUS_COMMENT_FOR;
}

/** The comment asked for in this task, taken once; null when none is, or it waited too long. */
export function takePendingComment(taskId: string, now = Date.now()) {
  const asked = pending;
  if (!asked || asked.taskId !== taskId) return null;
  pending = null;
  return now - asked.at < FOCUS_COMMENT_FOR ? asked.commentId : null;
}

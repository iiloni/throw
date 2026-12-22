import type { Comment } from '@throw/shared';
import { signedInUserId } from '@/lib/collections';

/** Who wrote a comment or made a change, as the timeline names them. */
export const author = (id: string | null) =>
  id !== null && id === signedInUserId ? 'You' : id ? 'Another member' : 'Deleted member';

/**
 * Who a reply's quote names: the agent for an agent's comment (THR-201: its name now, or the
 * token's until the device has heard of it), otherwise its author.
 */
export const speaker = (comment: Pick<Comment, 'userId' | 'viaTokenName'>, agentName?: string) =>
  (comment.viaTokenName && agentName) || comment.viaTokenName || author(comment.userId);

export { fullTime } from './history';

/** The surface a comment sits on: a quiet step off the task's own color, in either theme. */
export const commentSurface =
  'rounded-2xl bg-foreground/[0.04] ring-1 ring-foreground/[0.07] ring-inset';

/** The workspace's activity pane (ADR 0012), and a comment written beside it: a card of its own. */
export const activitySurface =
  'flex min-h-0 flex-col overflow-hidden rounded-3xl bg-card shadow-[0_1px_2px_oklch(0_0_0/0.06),0_12px_32px_-16px_oklch(0_0_0/0.18)]';

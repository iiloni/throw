import type { NotificationActor, NotificationKind, TaskNotification } from '@throw/shared';

/**
 * How an unread task's folded activity reads in one line (ADR 0023): what concerns the reader
 * first (a mention, or a reply to them), then what happened, latest first, and how much did.
 */

type Folded = Pick<
  TaskNotification,
  'kinds' | 'hasMention' | 'eventCount' | 'latestKind' | 'latestSummary'
>;

/** Whether the activity is addressed to the reader: a mention, or a reply to their comment. */
export function addressed(row: Pick<TaskNotification, 'kinds' | 'hasMention'>) {
  return row.hasMention ? 'mention' : row.kinds.includes('reply') ? 'reply' : null;
}

const ORDER: readonly NotificationKind[] = ['status', 'comment', 'created'];

export function notificationSummary(row: Folded) {
  const lead = addressed(row);
  const parts: string[] = [];
  if (lead === 'mention') parts.push('Mentioned you');
  else if (lead === 'reply') parts.push('Replied to you');
  // The latest change leads what happened, then the rest in a fixed order.
  const kinds = [
    ...(ORDER.includes(row.latestKind) ? [row.latestKind] : []),
    ...ORDER.filter((kind) => kind !== row.latestKind),
  ].filter((kind) => row.kinds.includes(kind));
  for (const kind of kinds) {
    if (kind === 'status') {
      const status = row.latestSummary.status;
      parts.push(status ? `Moved to ${status.name}` : 'Moved');
    } else if (kind === 'comment') {
      // A mention or a reply was a comment already.
      if (!lead) parts.push('Commented');
    } else parts.push('Created');
  }
  if (parts.length === 0) parts.push(lead ? 'Commented' : 'Updated');
  if (row.eventCount > 1) parts.push(`${row.eventCount} updates`);
  return parts.join(' · ');
}

/** Who made the latest change, as a row names them. */
export function actorName(actor: NotificationActor) {
  return actor.kind === 'github' ? 'GitHub' : actor.name;
}

/** How many tasks have unread activity, for a badge's accessible description. */
export function unreadLabel(count: number) {
  return count === 1 ? '1 task with unread activity' : `${count} tasks with unread activity`;
}

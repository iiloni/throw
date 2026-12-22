import type { NotificationKind, NotificationSettings, NotificationSummary } from '@throw/shared';

export type NotificationEvent =
  | { kind: 'created' }
  | { kind: 'status'; status: NonNullable<NotificationSummary['status']> }
  | {
      kind: 'comment';
      commentId: string;
      created: boolean;
      mentioned: readonly string[];
      repliedTo?: string | null;
    };

/** One comment may qualify several ways. The first enabled reason leads its summary. */
export function notificationKinds(
  event: NotificationEvent,
  userId: string,
  settings: NotificationSettings,
): NotificationKind[] {
  if (event.kind === 'created') return settings.newTasks ? ['created'] : [];
  if (event.kind === 'status') return settings.statusChanges ? ['status'] : [];
  const kinds: NotificationKind[] = [];
  if (settings.mentionsAndReplies) {
    if (event.mentioned.includes(userId)) kinds.push('mention');
    if (event.created && event.repliedTo === userId) kinds.push('reply');
  }
  if (event.created && settings.comments) kinds.push('comment');
  return kinds;
}

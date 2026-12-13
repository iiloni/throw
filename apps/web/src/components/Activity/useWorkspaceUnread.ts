import { useNotificationsSupport } from '@/lib/compatibility';
import { useUnreadNotificationCounts } from '@/lib/notificationsState';

/**
 * How many of a workspace's tasks have unread activity, for the badges that lead to Activity.
 * None while the server has no notifications: rows kept from before would count an Unread tab
 * the reader can no longer open.
 */
export function useWorkspaceUnread(workspaceId: string | undefined) {
  const supported = useNotificationsSupport();
  const counts = useUnreadNotificationCounts();
  return supported && workspaceId ? (counts.byWorkspace.get(workspaceId) ?? 0) : 0;
}

import type { Status } from '@throw/shared';
import {
  type ActivityFilter,
  type ActivityGrouping,
  type ActivityItem,
  useActivityFeed,
} from '@/lib/activityFeed';
import { useLocalRowsReady } from '@/lib/collections';
import { useAwaitingSync } from '@/lib/syncStatus';
import { ActivityFeed } from './ActivityFeed';

/** The All tab's feed, built only while it is shown. */
export function ActivityAllTab({
  workspaceId,
  filter,
  statuses,
  openTaskId,
  onClearFilters,
  onOpen,
  grouping,
  compact = false,
}: {
  workspaceId: string;
  filter: ActivityFilter;
  statuses: readonly Status[];
  openTaskId: string | null;
  onClearFilters: () => void;
  onOpen: (item: ActivityItem, from: HTMLElement) => void;
  grouping: ActivityGrouping;
  compact?: boolean;
}) {
  const { isLoading, loadMore, ...page } = useActivityFeed(workspaceId, filter);
  // Offline the collections never finish loading, though the device's rows are in: once they
  // are, an empty list is empty unless the server is still on its way.
  const localReady = useLocalRowsReady('projects', 'tasks', 'task_activity', 'comments');
  const awaiting = useAwaitingSync(isLoading, page.items.length);
  return (
    <ActivityFeed
      page={page}
      statuses={statuses}
      filtered={filter.projectId !== null || filter.actor !== 'all' || filter.kind !== 'all'}
      loading={page.items.length === 0 && (!localReady || awaiting)}
      openTaskId={openTaskId}
      onLoadMore={loadMore}
      onClearFilters={onClearFilters}
      onOpen={onOpen}
      grouping={grouping}
      compact={compact}
    />
  );
}

import { collapseSearch } from '@/components/Board/state';
import type { ActivityFilter } from '@/lib/activityFeed';
import { createStore } from '@/lib/store';
import type { ActivityTab } from './ActivityControls';

/** As wide as the board's docked search (`SIDEBAR_WIDTH`), which it takes turns with. */
export const ACTIVITY_SIDEBAR_WIDTH = 376;

/**
 * The page's width beside the navigation rail from which Activity opens as a sidebar out of
 * the rail rather than as its own page: the sidebar and a board of three or four columns.
 * Narrower, the rail's Activity goes to the page, as it does on a phone.
 */
export const ACTIVITY_SIDEBAR_MIN = 1180;

/** Whether the desktop Activity sidebar is open beside the navigation rail (THR-280). */
export const activitySidebarOpen = createStore(false);

export type ActivitySidebarView = { tab: ActivityTab; filter: ActivityFilter };

/** The sidebar's tab and filters, kept while it is shut and handed to the page it opens. */
export const activitySidebarView = createStore<ActivitySidebarView>({
  tab: 'unread',
  filter: { projectId: null, actor: 'all', kind: 'all' },
});

/**
 * Opens the sidebar. It takes the board's docked search's place beside the rail, so search
 * folds away, keeping what it narrowed the board by, as the rail's Search toggle leaves it.
 */
export function openActivitySidebar() {
  collapseSearch();
  activitySidebarOpen.set(true);
}

export function closeActivitySidebar() {
  activitySidebarOpen.set(false);
}

export function toggleActivitySidebar() {
  if (activitySidebarOpen.get()) closeActivitySidebar();
  else openActivitySidebar();
}

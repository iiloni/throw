import { motionValue } from 'motion/react';
import { board, collapseSearch } from '@/components/Board/state';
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

/**
 * The Activity sidebar's column as drawn, which the board's docked search takes over as it
 * stands when the two trade places (`dockedFrameWidth` in BoardSearch).
 */
export const activityColumn = motionValue(0);

/** Whether the desktop Activity sidebar is open beside the navigation rail (THR-280). */
export const activitySidebarOpen = createStore(false);

export type ActivitySidebarView = { tab: ActivityTab; filter: ActivityFilter };

/** The sidebar's tab and filters, kept while it is shut and handed to the page it opens. */
export const activitySidebarView = createStore<ActivitySidebarView>({
  tab: 'unread',
  filter: { projectId: null, actor: 'all', kind: 'all' },
});

/**
 * Why the sidebar's next open or close is no slide: it trades places with the board's docked
 * search (`search`), whose column it takes as it stands, so only the content changes; or it
 * grows into the full Activity page (`page`), which the page transition draws. The sidebar reads
 * it once, as it opens or shuts (`takeSidebarHandoff`).
 */
export type SidebarHandoff = 'search' | 'page';
let handoff: SidebarHandoff | null = null;

/** Notes why the sidebar is about to shut before what shuts it (a navigation) happens. */
export function expectSidebarHandoff(reason: SidebarHandoff) {
  handoff = reason;
}

export function takeSidebarHandoff() {
  const taken = handoff;
  handoff = null;
  return taken;
}

/**
 * Opens the sidebar. It takes the board's docked search's place beside the rail, so search
 * folds away, keeping what it narrowed the board by, as the rail's Search toggle leaves it.
 */
export function openActivitySidebar() {
  if (activitySidebarOpen.get()) return;
  handoff = board.get().searching ? 'search' : null;
  collapseSearch();
  activitySidebarOpen.set(true);
}

/** Shuts the sidebar: sliding into the rail, or in place for search or the page (`handoff`). */
export function closeActivitySidebar(reason: SidebarHandoff | null = null) {
  if (!activitySidebarOpen.get()) return;
  handoff = reason;
  activitySidebarOpen.set(false);
}

export function toggleActivitySidebar() {
  if (activitySidebarOpen.get()) closeActivitySidebar();
  else openActivitySidebar();
}

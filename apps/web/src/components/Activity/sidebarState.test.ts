import { afterEach, describe, expect, it } from 'vitest';
import { board, update } from '@/components/Board/state';
import {
  activitySidebarOpen,
  closeActivitySidebar,
  openActivitySidebar,
  takeSidebarHandoff,
  toggleActivitySidebar,
} from './sidebarState';

afterEach(() => {
  closeActivitySidebar();
  update({ searching: false });
});

describe('the Activity sidebar’s state (THR-280)', () => {
  it('opens and shuts, and toggles between the two', () => {
    expect(activitySidebarOpen.get()).toBe(false);
    toggleActivitySidebar();
    expect(activitySidebarOpen.get()).toBe(true);
    toggleActivitySidebar();
    expect(activitySidebarOpen.get()).toBe(false);
    openActivitySidebar();
    expect(activitySidebarOpen.get()).toBe(true);
    closeActivitySidebar();
    expect(activitySidebarOpen.get()).toBe(false);
  });

  it('folds the board’s search away as it opens, keeping what search typed', () => {
    update({ searching: true, filter: { ...board.get().filter, query: 'deploy' } });
    openActivitySidebar();
    expect(board.get().searching).toBe(false);
    expect(board.get().filter.query).toBe('deploy');
    expect(activitySidebarOpen.get()).toBe(true);
    // It takes search's column as it stands rather than sliding out of the rail.
    expect(takeSidebarHandoff()).toBe('search');
  });

  it('slides unless it trades places with search or grows into the page', () => {
    openActivitySidebar();
    expect(takeSidebarHandoff()).toBeNull();
    closeActivitySidebar('search');
    expect(takeSidebarHandoff()).toBe('search');
    expect(takeSidebarHandoff()).toBeNull();
    openActivitySidebar();
    closeActivitySidebar('page');
    expect(takeSidebarHandoff()).toBe('page');
    openActivitySidebar();
    closeActivitySidebar();
    expect(takeSidebarHandoff()).toBeNull();
  });
});

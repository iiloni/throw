import { afterEach, describe, expect, it } from 'vitest';
import { board, update } from '@/components/Board/state';
import {
  activitySidebarOpen,
  closeActivitySidebar,
  openActivitySidebar,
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
  });
});

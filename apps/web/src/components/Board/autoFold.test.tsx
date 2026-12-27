import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBoardBoundary, useCatchingUp } from './boundary';
import { type BoardData, laneOf, type Project, type Status, type Task } from './model';
import {
  board,
  carryTo,
  finishCarrying,
  holdBoard,
  initialBoard,
  receiveBoard,
  releaseBoard,
  revealStatus,
  setFilter,
  startCarrying,
  update,
  useCollapsedColumns,
} from './state';

const taken = vi.hoisted(() => ({ covering: false }));
vi.mock('@/lib/collections', () => ({ useTasksCovered: () => taken.covering }));
vi.mock('@/lib/tasks', () => ({}));
vi.mock('@/lib/descriptionEditing', () => ({ flushTaskDescription: vi.fn() }));

const status = (project: string, name: string, category: Status['category']): Status => ({
  id: `${project}-${name.toLowerCase()}`,
  name,
  category,
  isDefault: name === 'Next' || name === 'Done',
});

const statuses = (id: string) => [
  status(id, 'Ideas', 'backlog'),
  status(id, 'Next', 'active'),
  status(id, 'Review', 'active'),
  status(id, 'Done', 'done'),
];

function project(id: string): Project {
  return {
    id,
    key: id.toUpperCase(),
    name: id,
    color: 'blue',
    icon: null,
    statuses: statuses(id),
    tags: [],
    priorityNames: [],
  };
}

function task(id: string, projectId: string, statusId: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    number: 1,
    title: id,
    statusId,
    priority: 3,
    size: null,
    position: 'a0',
    primaryTagId: null,
    secondaryTagIds: [],
    parentId: null,
    closedAt: null,
    projectId,
    ...extra,
  };
}

const actions = { rename() {}, place: () => true, send: () => true };
const thr = project('thr');
const NEXT = 'thr-next';
const REVIEW = 'thr-review';

/** The project board with these tasks, as sync gives it. */
function sync(tasks: Task[], awaitingTasks = false, catchingUp = false) {
  const data: BoardData = { project: thr, tasks };
  act(() => receiveBoard(data, actions, awaitingTasks, catchingUp));
  return data;
}

function columns(of: Project = thr) {
  return renderHook(() => useCollapsedColumns(of)).result;
}

describe('auto-collapse when empty', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    taken.covering = false;
    board.set(initialBoard());
  });

  it('folds an empty column as it is turned on, and opens it when a card arrives', () => {
    sync([task('a', 'thr', NEXT)]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    expect(folds.current.foldsWhenEmpty(REVIEW)).toBe(true);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    sync([task('a', 'thr', REVIEW)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    sync([task('a', 'thr', NEXT)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
  });

  it('leaves a column with cards open as it is turned on, and other columns alone', () => {
    sync([task('a', 'thr', REVIEW)]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    sync([]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    expect(folds.current.isCollapsed(NEXT)).toBe(false);
  });

  it('keeps a fold made by hand until the column next empties or fills', () => {
    sync([]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    // Opened by hand while empty: it stays open as the board syncs on.
    act(() => folds.current.setCollapsed(REVIEW, false));
    sync([task('b', 'thr', NEXT)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    // It fills: open, as auto would have it anyway. Folded by hand, it stays folded with cards.
    sync([task('a', 'thr', REVIEW)]);
    act(() => folds.current.setCollapsed(REVIEW, true));
    sync([task('a', 'thr', REVIEW), task('b', 'thr', REVIEW)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    // Emptying is the next trigger: it folds, and filling again opens it.
    sync([]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    sync([task('a', 'thr', REVIEW)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
  });

  it('counts every card, whatever the search and filters leave', () => {
    sync([task('a', 'thr', REVIEW)]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    act(() => setFilter({ query: 'nothing matches this' }));
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
  });

  it('counts cards only: a subtask under its parent leaves the column empty', () => {
    sync([task('p', 'thr', NEXT), task('s', 'thr', REVIEW, { parentId: 'p' })]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
  });

  it('waits for tasks to load before it folds anything', () => {
    sync([task('a', 'thr', REVIEW)]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    act(() => folds.current.setCollapsed(REVIEW, true));
    board.set(initialBoard());
    sync([], true);
    sync([task('a', 'thr', REVIEW)]);
    // No trigger: the column never emptied, so the fold made by hand holds.
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
  });

  describe('after a fresh load, while the device catches up', () => {
    /** Review on auto and last seen empty, then a fresh load that shows the device's own rows. */
    function reload(openedByHand: boolean, stored: Task[]) {
      sync([task('a', 'thr', NEXT)]);
      const folds = columns();
      act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
      if (openedByHand) act(() => folds.current.setCollapsed(REVIEW, false));
      board.set(initialBoard());
      sync(stored, false, true);
      return folds;
    }

    it('keeps a column opened by hand open when the stored rows are older', () => {
      const folds = reload(true, [task('a', 'thr', REVIEW)]);
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
      sync([task('a', 'thr', NEXT)], false, true);
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
      sync([task('a', 'thr', NEXT)]);
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
      // The next card in and out ends it as ever.
      sync([task('a', 'thr', REVIEW)]);
      sync([task('a', 'thr', NEXT)]);
      expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    });

    it('opens a column that filled while the app was closed', () => {
      const folds = reload(false, [task('a', 'thr', NEXT)]);
      sync([task('a', 'thr', REVIEW)]);
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    });

    it('settles once caught up, also when the rows were already the latest', () => {
      const tasks = [task('a', 'thr', REVIEW)];
      const folds = reload(false, tasks);
      expect(folds.current.isCollapsed(REVIEW)).toBe(true);
      const data: BoardData = { project: thr, tasks };
      act(() => receiveBoard(data, actions, false, true));
      act(() => receiveBoard(data, actions));
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    });

    it('opens to a card dropped into it without waiting', () => {
      const folds = reload(false, [task('a', 'thr', NEXT)]);
      sync([task('a', 'thr', REVIEW)], false, true);
      expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    });

    it('keeps a fold made by hand meanwhile', () => {
      const folds = reload(true, [task('a', 'thr', REVIEW)]);
      act(() => folds.current.setCollapsed(REVIEW, true));
      sync([task('a', 'thr', REVIEW)]);
      expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    });

    describe('with a move over its rows that an earlier page sent', () => {
      /** The board as its boundary fills it, once the rows are in but the move still covers one. */
      function cover(tasks: Task[]) {
        taken.covering = true;
        const { rerender } = renderHook(
          ({ tasks, loading }: { tasks: Task[]; loading: boolean }) =>
            useBoardBoundary({ project: thr, tasks }, actions, false, useCatchingUp(loading)),
          { initialProps: { tasks, loading: true } },
        );
        const show = (tasks: Task[]) => rerender({ tasks, loading: false });
        show(tasks);
        const uncover = (tasks: Task[]) => {
          taken.covering = false;
          show(tasks);
        };
        return { show, uncover };
      }

      it('keeps a column opened by hand open when the card has left it since', () => {
        const folds = reload(true, [task('a', 'thr', REVIEW)]);
        const { show, uncover } = cover([task('a', 'thr', REVIEW)]);
        uncover([task('a', 'thr', NEXT)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(false);
        show([task('a', 'thr', REVIEW)]);
        show([task('a', 'thr', NEXT)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(true);
      });

      it('opens a column that holds the card once the move is through', () => {
        const folds = reload(false, [task('a', 'thr', REVIEW)]);
        const { uncover } = cover([task('a', 'thr', REVIEW)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(true);
        uncover([task('a', 'thr', REVIEW)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(false);
      });

      it('opens and folds a column at once as a drop fills and empties it', () => {
        const folds = reload(false, [task('a', 'thr', NEXT)]);
        const { show } = cover([task('a', 'thr', NEXT)]);
        show([task('a', 'thr', REVIEW)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(false);
        show([task('a', 'thr', NEXT)]);
        expect(folds.current.isCollapsed(REVIEW)).toBe(true);
      });
    });
  });

  it('stays a strip under a held card, and opens once the drop lands', () => {
    sync([task('a', 'thr', NEXT)]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    holdBoard();
    sync([task('a', 'thr', REVIEW)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    act(() => {
      releaseBoard([]);
    });
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
  });

  it('opens to a card carried into it, folding again if the card moves on or is put back', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query }));
    const synced = [task('a', 'thr', NEXT)];
    sync(synced);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    const carryInto = (statusId: string) =>
      act(() => {
        carryTo({ ...synced[0]!, statusId });
        revealStatus(statusId);
      });
    act(() => {
      startCarrying('a');
    });
    // The card keeps its focus on screen, so the column opens as any folded one does.
    carryInto(REVIEW);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    carryInto(NEXT);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    carryInto(REVIEW);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    act(() => update({ carrying: null }));
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
  });

  it('stays open once a carried card is set down in it', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: true, media: query }));
    const synced = [task('a', 'thr', NEXT)];
    sync(synced);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    act(() => {
      startCarrying('a');
      carryTo({ ...synced[0]!, statusId: REVIEW });
      revealStatus(REVIEW);
    });
    act(() => {
      finishCarrying();
    });
    // The write has yet to come back from sync, and the column waits for it open.
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
    sync([{ ...synced[0]!, statusId: REVIEW }]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(false);
  });

  it('leaves the column as it is shown when turned off', () => {
    sync([]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, false));
    expect(folds.current.foldsWhenEmpty(REVIEW)).toBe(false);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
    sync([task('a', 'thr', REVIEW)]);
    expect(folds.current.isCollapsed(REVIEW)).toBe(true);
  });

  it('keeps the setting per board', () => {
    sync([]);
    const folds = columns();
    act(() => folds.current.setFoldsWhenEmpty(REVIEW, true));
    expect(columns({ ...thr, id: 'other' }).current.foldsWhenEmpty(REVIEW)).toBe(false);
  });

  describe('on the workspace board', () => {
    const cat = project('cat');
    const workspace: Project = {
      id: 'workspace:w',
      key: null,
      name: 'All projects',
      color: 'gray',
      icon: null,
      statuses: [...thr.statuses, ...cat.statuses],
      tags: [],
      priorityNames: [],
      members: [thr, cat],
    };
    const review = laneOf({ name: 'Review', category: 'active' });

    function syncWorkspace(tasks: Task[]) {
      act(() => receiveBoard({ project: workspace, tasks }, actions));
    }

    it('folds a lane while no shown project has a card in it', () => {
      syncWorkspace([task('a', 'cat', 'cat-review')]);
      const folds = columns(workspace);
      act(() => folds.current.setFoldsWhenEmpty(review, true));
      expect(folds.current.isCollapsed(review)).toBe(false);
      syncWorkspace([task('a', 'cat', 'cat-next')]);
      expect(folds.current.isCollapsed(review)).toBe(true);
      syncWorkspace([task('a', 'thr', REVIEW)]);
      expect(folds.current.isCollapsed(review)).toBe(false);
      // The lane's own fold, kept across workspaces, is left as it was.
      expect(localStorage.getItem('throw-workspace-board-lanes-folded')).toBeNull();
    });
  });
});

import { act, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBoardSetting, setBoardSetting } from './boardSettings';
import { mockBoards } from './mockData';
import {
  type BoardActions,
  board,
  clampTaskPaneWidth,
  collapseZoneGallery,
  current,
  DEFAULT_TASK_PANE_WIDTH,
  foldingColumnOf,
  initialBoard,
  openSubtask,
  receiveBoard,
  setSubtasksAsCards,
  setTaskPaneWidth,
  setZoneView,
  update,
  useBoardSettings,
  useCollapsedColumns,
  useTaskPaneWidth,
} from './state';

describe('subtasks as cards', () => {
  beforeEach(() => {
    localStorage.clear();
    board.set(initialBoard());
  });

  it('keeps the choice on the device for the next board', () => {
    localStorage.setItem('throw-board-settings', JSON.stringify({ zoneLabels: true }));
    setSubtasksAsCards(true);
    expect(board.get().subtasksAsCards).toBe(true);
    expect(JSON.parse(localStorage.getItem('throw-board-settings') ?? '{}')).toMatchObject({
      zoneLabels: true,
      subtasksAsCards: true,
    });
    expect(initialBoard().subtasksAsCards).toBe(true);
    setSubtasksAsCards(false);
    expect(initialBoard().subtasksAsCards).toBe(false);
  });

  it('starts off when nothing or something unreadable is stored', () => {
    expect(initialBoard().subtasksAsCards).toBe(false);
    localStorage.setItem('throw-board-settings', '{');
    expect(initialBoard().subtasksAsCards).toBe(false);
  });

  it('follows each project board’s own setting over the default', () => {
    const [first, second] = mockBoards();
    const actions = { place: () => true, send: () => true } as unknown as BoardActions;
    act(() => receiveBoard(first!, actions));
    act(() => setBoardSetting(first!.project.id, 'subtasksAsCards', true));
    expect(board.get().subtasksAsCards).toBe(true);
    // The default leaves a board that sets its own alone.
    act(() => setSubtasksAsCards(false));
    expect(board.get().subtasksAsCards).toBe(true);
    act(() => receiveBoard(second!, actions));
    expect(board.get().subtasksAsCards).toBe(false);
    act(() => receiveBoard(first!, actions));
    expect(board.get().subtasksAsCards).toBe(true);
    act(() => resetBoardSetting(first!.project.id));
    expect(board.get().subtasksAsCards).toBe(false);
  });

  it('keeps the workspace board on the default', () => {
    const [first] = mockBoards();
    const workspace = {
      ...first!,
      project: { ...first!.project, id: 'workspace:w1', members: [first!.project] },
    };
    localStorage.setItem(
      'throw-board-settings:workspace:w1',
      JSON.stringify({ subtasksAsCards: true }),
    );
    act(() => receiveBoard(workspace, { place: () => true } as unknown as BoardActions));
    expect(board.get().subtasksAsCards).toBe(false);
    act(() => setSubtasksAsCards(true));
    expect(board.get().subtasksAsCards).toBe(true);
  });

  it('shows the board on screen’s settings to its components', () => {
    const [first, second] = mockBoards();
    const actions = { place: () => true } as unknown as BoardActions;
    act(() => receiveBoard(first!, actions));
    setBoardSetting(first!.project.id, 'zoneLabels', true);
    const { result } = renderHook(() => useBoardSettings());
    expect(result.current.zoneLabels).toBe(true);
    act(() => receiveBoard(second!, actions));
    expect(result.current.zoneLabels).toBe(false);
  });
});

describe('folded columns', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    board.set(initialBoard(mockBoards()));
  });

  /** A top-level card in an active column of the board shown, and that column. */
  function activeCard() {
    const { project, tasks } = current();
    const task = tasks.find(
      (item) =>
        item.parentId === null &&
        project.statuses.find((status) => status.id === item.statusId)?.category === 'active',
    )!;
    return { project, task, column: foldingColumnOf(project, task)! };
  }

  function Folded({ columnId }: { columnId: string }) {
    const { isCollapsed } = useCollapsedColumns(current().project);
    return <p>{isCollapsed(columnId) ? 'folded' : 'open'}</p>;
  }

  it('keeps a project’s folded columns under that project, on the device', () => {
    const { project, column } = activeCard();
    const { result } = renderHook(() => useCollapsedColumns(project));
    act(() => result.current.setCollapsed(column, true));
    expect(result.current.isCollapsed(column)).toBe(true);
    expect(JSON.parse(localStorage.getItem(`throw-board-collapsed:${project.id}`)!)).toEqual([
      column,
    ]);
    const other = renderHook(() => useCollapsedColumns({ ...project, id: 'another' }));
    expect(other.result.current.isCollapsed(column)).toBe(false);
  });

  it('opens the folded column of a task opened on a desktop', () => {
    const { task, column } = activeCard();
    render(<Folded columnId={column} />);
    const { result } = renderHook(() => useCollapsedColumns(current().project));
    act(() => result.current.setCollapsed(column, true));
    expect(screen.getByText('folded')).toBeInTheDocument();
    act(() => update({ openTaskId: task.id }));
    expect(screen.getByText('open')).toBeInTheDocument();
  });

  const actions = { rename() {}, place: () => true, send: () => true };

  /** The board shown, given to it as sync would, with its tasks landing before its statuses. */
  function tasksBeforeStatuses() {
    const data = current();
    board.set(initialBoard());
    const early = { ...data, project: { ...data.project, statuses: [] } };
    act(() => receiveBoard(early, actions));
    return data;
  }

  it('opens the folded column of a task opened before its status synced, once it syncs', () => {
    const { task, column } = activeCard();
    const { result } = renderHook(() => useCollapsedColumns(current().project));
    act(() => result.current.setCollapsed(column, true));
    const data = tasksBeforeStatuses();
    render(<Folded columnId={column} />);
    act(() => update({ openTaskId: task.id }));
    expect(screen.getByText('folded')).toBeInTheDocument();
    act(() => receiveBoard(data, actions));
    expect(board.get().openTaskId).toBe(task.id);
    expect(screen.getByText('open')).toBeInTheDocument();
  });

  it('keeps a column folded after its task opened, as sync goes on', () => {
    const { task, column } = activeCard();
    const data = tasksBeforeStatuses();
    act(() => update({ openTaskId: task.id }));
    act(() => receiveBoard(data, actions));
    render(<Folded columnId={column} />);
    const { result } = renderHook(() => useCollapsedColumns(current().project));
    act(() => result.current.setCollapsed(column, true));
    act(() => receiveBoard({ ...data, tasks: [...data.tasks] }, actions));
    expect(board.get().openTaskId).toBe(task.id);
    expect(screen.getByText('folded')).toBeInTheDocument();
  });

  it('forgets a column waiting to open when its task is left first', () => {
    const { task, column } = activeCard();
    const { result } = renderHook(() => useCollapsedColumns(current().project));
    act(() => result.current.setCollapsed(column, true));
    const data = tasksBeforeStatuses();
    render(<Folded columnId={column} />);
    act(() => update({ openTaskId: task.id }));
    act(() => update({ openTaskId: null }));
    act(() => receiveBoard(data, actions));
    expect(screen.getByText('folded')).toBeInTheDocument();
  });

  it('leaves the desktop’s folded columns alone on a phone', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query }));
    const { task, column } = activeCard();
    render(<Folded columnId={column} />);
    const { result } = renderHook(() => useCollapsedColumns(current().project));
    act(() => result.current.setCollapsed(column, true));
    act(() => update({ openTaskId: task.id }));
    expect(screen.getByText('folded')).toBeInTheDocument();
  });

  it('keeps a flag per lane on the workspace board, cancelled lanes folded at first', () => {
    const workspace = { ...current().project, members: [] };
    const { result } = renderHook(() => useCollapsedColumns(workspace));
    expect(result.current.isCollapsed('lane:cancelled:cancelled')).toBe(true);
    expect(result.current.isCollapsed('lane:active:review')).toBe(false);
    act(() => result.current.setCollapsed('lane:active:review', true));
    expect(result.current.isCollapsed('lane:active:review')).toBe(true);
    expect(result.current.isCollapsed('lane:active:next')).toBe(false);
    act(() => result.current.setCollapsed('lane:cancelled:cancelled', false));
    expect(result.current.isCollapsed('lane:cancelled:cancelled')).toBe(false);
    expect(JSON.parse(localStorage.getItem('throw-workspace-board-lanes-folded')!)).toEqual({
      'lane:active:review': true,
      'lane:cancelled:cancelled': false,
    });
  });

  it('follows the category a workspace board folded before it had lanes', () => {
    localStorage.setItem('throw-workspace-board-folded', JSON.stringify({ done: true }));
    const workspace = { ...current().project, members: [] };
    const { result } = renderHook(() => useCollapsedColumns(workspace));
    expect(result.current.isCollapsed('lane:done:done')).toBe(true);
    expect(result.current.isCollapsed('lane:done:shipped')).toBe(true);
    expect(result.current.isCollapsed('lane:active:review')).toBe(false);
  });
});

describe('task trail', () => {
  beforeEach(() => {
    localStorage.clear();
    board.set(initialBoard(mockBoards()));
  });

  it('unwinds instead of stacking a duplicate when following a relation back into the trail', () => {
    const [a, b, c] = current().tasks;
    update({ openTaskId: a!.id });
    openSubtask(b!.id);
    openSubtask(c!.id);
    expect(board.get().taskTrail).toEqual([a!.id, b!.id]);
    expect(board.get().openTaskId).toBe(c!.id);

    // Following a link back to A unwinds B and C rather than pushing C onto [A, B] with A open.
    openSubtask(a!.id);
    expect(board.get().openTaskId).toBe(a!.id);
    expect(board.get().taskTrail).toEqual([]);
  });
});

describe('task split-pane width', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('defaults to 440 when nothing or invalid data is stored', () => {
    const { result } = renderHook(() => useTaskPaneWidth());
    expect(result.current[0]).toBe(DEFAULT_TASK_PANE_WIDTH);

    for (const bad of ['{', '0', '-120', '"wide"', 'null']) {
      localStorage.setItem('throw-task-pane-width', bad);
      const next = renderHook(() => useTaskPaneWidth());
      expect(next.result.current[0]).toBe(DEFAULT_TASK_PANE_WIDTH);
    }
  });

  it('persists rounded positive widths in localStorage and shares them across readers', () => {
    const first = renderHook(() => useTaskPaneWidth());
    const second = renderHook(() => useTaskPaneWidth());

    act(() => setTaskPaneWidth(612.4));
    expect(first.result.current[0]).toBe(612);
    expect(second.result.current[0]).toBe(612);
    expect(localStorage.getItem('throw-task-pane-width')).toBe('612');

    // Non-positive or non-finite values are ignored without clobbering the stored width.
    act(() => {
      setTaskPaneWidth(0);
      setTaskPaneWidth(-50);
      setTaskPaneWidth(Number.NaN);
      setTaskPaneWidth(Number.POSITIVE_INFINITY);
    });
    expect(first.result.current[0]).toBe(612);
    expect(localStorage.getItem('throw-task-pane-width')).toBe('612');
  });

  it('clamps to the frame bounds without clobbering stored widths on narrow or unmeasured frames', () => {
    act(() => setTaskPaneWidth(680));
    const { result } = renderHook(() => useTaskPaneWidth());

    // Initial mount before ResizeObserver measures the frame: keep the stored width.
    expect(clampTaskPaneWidth(result.current[0], 0, 340)).toBe(680);
    // Transient narrow viewport clamps rendered width to 62% of frameWidth.
    expect(clampTaskPaneWidth(result.current[0], 900, 340)).toBeCloseTo(558, 5);
    // Very narrow viewport clamps to PANE_MIN.
    expect(clampTaskPaneWidth(result.current[0], 400, 340)).toBe(340);
    // Stored width is untouched, so widening restores the preference.
    expect(localStorage.getItem('throw-task-pane-width')).toBe('680');
    expect(clampTaskPaneWidth(result.current[0], 1440, 340)).toBe(680);
    // Sub-minimum stored values still render at least PANE_MIN.
    expect(clampTaskPaneWidth(200, 0, 340)).toBe(340);
    expect(clampTaskPaneWidth(200, 1440, 340)).toBe(340);
  });
});

describe('side rail gallery state', () => {
  beforeEach(() => {
    localStorage.clear();
    board.set(initialBoard(mockBoards()));
  });

  it('remembers whether a rail entered full gallery from a panel or a strip and restores it', () => {
    setZoneView('backlog', 'panel');
    setZoneView('closed', 'panel');

    // Entering full gallery from a panel remembers 'panel' and steps the opposite rail to strip.
    setZoneView('backlog', 'full');
    expect(board.get().backlog).toBe('full');
    expect(board.get().closed).toBe('strip');
    expect(board.get().railBeforeFull.backlog).toBe('panel');
    expect(collapseZoneGallery('backlog')).toBe('panel');
    expect(board.get().backlog).toBe('panel');

    // Entering full gallery straight from a strip remembers 'strip'.
    setZoneView('closed', 'strip');
    setZoneView('closed', 'full');
    expect(board.get().closed).toBe('full');
    expect(board.get().backlog).toBe('strip');
    expect(board.get().railBeforeFull.closed).toBe('strip');
    expect(collapseZoneGallery('closed')).toBe('strip');
    expect(board.get().closed).toBe('strip');
  });

  it('keeps the remembered pre-gallery state across idempotent full transitions and updates on re-entry', () => {
    setZoneView('backlog', 'strip');
    setZoneView('backlog', 'full');
    setZoneView('backlog', 'full');
    expect(board.get().railBeforeFull.backlog).toBe('strip');

    // Returning to a column via the header toggle and opening full again now remembers 'panel'.
    setZoneView('backlog', 'panel');
    expect(collapseZoneGallery('backlog')).toBeNull();
    setZoneView('backlog', 'full');
    expect(board.get().railBeforeFull.backlog).toBe('panel');
    expect(collapseZoneGallery('backlog')).toBe('panel');
    expect(board.get().backlog).toBe('panel');
  });
});

describe('side rails across boards', () => {
  const actions = { rename() {}, place: () => true, send: () => true };

  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal('innerWidth', 1280);
    board.set(initialBoard());
  });

  it('starts the first board of a load from the window’s width', () => {
    const [first] = mockBoards();
    act(() => receiveBoard(first!, actions));
    expect(board.get().backlog).toBe('panel');
    expect(board.get().closed).toBe('strip');
  });

  it('keeps the rails as they were on another project or the workspace board', () => {
    const [first, second, third] = mockBoards();
    const workspace = { ...third!, project: { ...third!.project, id: 'workspace', members: [] } };
    act(() => receiveBoard(first!, actions));
    setZoneView('closed', 'panel');
    setZoneView('backlog', 'strip');
    setZoneView('backlog', 'full');
    update({ railPeek: 'closed', openTaskId: first!.tasks[0]!.id, backlogFilter: 'x' });

    act(() => receiveBoard(second!, actions));
    expect(board.get()).toMatchObject({
      backlog: 'full',
      closed: 'strip',
      railBeforeFull: { backlog: 'strip' },
      // A peek belongs to the pointer, and the rest is the project's own view.
      railPeek: null,
      openTaskId: null,
      backlogFilter: null,
    });

    expect(collapseZoneGallery('backlog')).toBe('strip');
    act(() => receiveBoard(workspace, actions));
    expect(board.get()).toMatchObject({ backlog: 'strip', closed: 'strip' });
    act(() => receiveBoard(first!, actions));
    expect(board.get()).toMatchObject({ backlog: 'strip', closed: 'strip' });
  });
});

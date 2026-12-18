import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { type DragState, drag, LONG_PRESS_MS } from './drag';
import { mockBoards } from './mockData';
import type { BoardData, Project, Status, Task } from './model';
import { FlowTrack, type Folding, PhoneBoard, phoneColumns } from './PhoneBoard';
import { zoneStatuses } from './SideZone';
import { board, countIn, current, initialBoard, setFilter, setSubtasksAsCards } from './state';

const statuses = (...names: string[]) =>
  names.map(
    (name, index): Status => ({
      id: name.toLowerCase(),
      name,
      category: 'active',
      isDefault: index === 0,
      color: null,
    }),
  );

const heldCard: DragState = {
  ids: ['task'],
  width: 280,
  height: 80,
  grab: { x: 20, y: 20 },
  origin: 'active',
  priority: 3,
  target: null,
  rail: null,
  phase: 'dragging',
  swallowed: false,
  touch: true,
  over: false,
  page: 0,
  nest: null,
  promote: false,
  moved: true,
};

describe('phoneColumns', () => {
  const [next, implementation, review] = statuses('Next', 'Implementation', 'Review');

  it('pages through the columns left open', () => {
    const folded = new Set(['implementation']);
    expect(phoneColumns([next!, implementation!, review!], (id) => folded.has(id))).toEqual([
      next,
      review,
    ]);
  });

  it('keeps the first column when every one is folded, so the pager is never empty', () => {
    expect(phoneColumns([next!, implementation!, review!], () => true)).toEqual([next]);
    expect(phoneColumns([], () => true)).toEqual([]);
  });
});

describe('FlowTrack', () => {
  const all = statuses('Next', 'Implementation', 'Review');
  const open = [all[0]!, all[2]!];

  beforeEach(() => {
    localStorage.clear();
    board.set(initialBoard(mockBoards()));
  });

  function track(folding: Partial<Folding> = {}, pages = open, page = 0) {
    const onTurn = vi.fn();
    const onCollapse = vi.fn();
    const onExpand = vi.fn();
    render(
      <FlowTrack
        statuses={pages}
        page={page}
        onTurn={onTurn}
        folding={{ statuses: all, onCollapse, onExpand, ...folding }}
      />,
    );
    return {
      onTurn,
      onCollapse,
      onExpand,
      nav: screen.getByRole('navigation', { name: 'Columns' }),
    };
  }

  it('shows a folded column as a short handle in its place, which opens it', () => {
    const { nav, onExpand, onTurn } = track();
    const buttons = within(nav).getAllByRole('button');
    expect(buttons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Next, 0 tasks',
      'Expand Implementation column, 0 tasks',
      'Review, 0 tasks',
    ]);
    expect(buttons[1]).toHaveAttribute('aria-expanded', 'false');
    expect(buttons[1]).toHaveAttribute('data-folded');
    expect(buttons[0]).toHaveAttribute('aria-current', 'page');
    fireEvent.click(buttons[1]!);
    expect(onExpand).toHaveBeenCalledWith('implementation');
    fireEvent.click(buttons[2]!);
    expect(onTurn).toHaveBeenCalledWith(1);
  });

  it('folds the current column from the end of its name’s row, and focuses the handle it became', () => {
    const { onCollapse } = track({}, all, 1);
    const fold = screen.getByRole('button', { name: 'Collapse Implementation column' });
    expect(fold).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(fold);
    expect(onCollapse).toHaveBeenCalledWith('implementation');
    expect(document.activeElement).toBe(
      document.querySelector('[data-column-id="implementation"]'),
    );
  });

  it('offers no fold for the last column left open', () => {
    track({}, [all[1]!]);
    expect(screen.queryByRole('button', { name: /^Collapse/ })).not.toBeInTheDocument();
  });

  describe('with auto-collapse', () => {
    function autoTrack(on = false) {
      const set = vi.fn();
      const tracked = track({ auto: { on: () => on, set } }, all, 1);
      const button = screen.getByRole('button', { name: 'Folding for Implementation' });
      return { ...tracked, set, button };
    }
    const choice = (name: string) => screen.getByRole('radio', { name });

    it('opens Open, Auto and Fold from the fold button, with the choice in effect checked', async () => {
      const { button, set } = autoTrack();
      expect(button).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(button);
      expect(button).toHaveAttribute('aria-expanded', 'true');
      expect(
        within(screen.getByRole('radiogroup', { name: 'Folding for Implementation' }))
          .getAllByRole('radio')
          .map((radio) => [radio.textContent, radio.getAttribute('aria-checked')]),
      ).toEqual([
        ['Open', 'true'],
        ['Auto', 'false'],
        ['Fold', 'false'],
      ]);
      expect(choice('Open')).toHaveFocus();
      fireEvent.click(choice('Auto'));
      expect(set).toHaveBeenCalledWith('implementation', true);
      await waitFor(() => expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument());
      expect(button).toHaveFocus();
    });

    it('marks a column set to auto-collapse, and Open turns it off', () => {
      const { button, set } = autoTrack(true);
      expect(button.querySelector('[data-auto-fold]')).not.toBeNull();
      fireEvent.click(button);
      expect(choice('Auto')).toHaveAttribute('aria-checked', 'true');
      fireEvent.click(choice('Open'));
      expect(set).toHaveBeenCalledWith('implementation', false);
    });

    it('folds the column from Fold, turning auto off, and focuses its handle', () => {
      const { button, set, onCollapse } = autoTrack(true);
      fireEvent.click(button);
      fireEvent.click(choice('Fold'));
      expect(set).toHaveBeenCalledWith('implementation', false);
      expect(onCollapse).toHaveBeenCalledWith('implementation');
      expect(document.activeElement).toBe(
        document.querySelector('[data-column-id="implementation"]'),
      );
    });

    it('folds at once when the button is held, and the release opens nothing', () => {
      vi.useFakeTimers();
      try {
        const { button, onCollapse, set } = autoTrack(true);
        fireEvent.pointerDown(button, { button: 0, clientX: 10, clientY: 10 });
        act(() => vi.advanceTimersByTime(LONG_PRESS_MS));
        expect(onCollapse).toHaveBeenCalledWith('implementation');
        expect(set).toHaveBeenCalledWith('implementation', false);
        fireEvent.pointerUp(button);
        fireEvent.click(button);
        expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });

    it('folds an empty column opened by hand when Auto is chosen again, keeping auto on', () => {
      const active = current().project.statuses.filter((item) => item.category === 'active');
      const [column] = active;
      const state = board.get();
      board.set({
        ...state,
        boards: state.boards.map((item) => ({
          ...item,
          tasks: item.tasks.filter((task) => task.statusId !== column!.id),
        })),
      });
      const set = vi.fn();
      const { onCollapse } = track({ statuses: active, auto: { on: () => true, set } }, active, 0);
      fireEvent.click(screen.getByRole('button', { name: `Folding for ${column!.name}` }));
      fireEvent.click(choice('Auto'));
      expect(onCollapse).toHaveBeenCalledWith(column!.id);
      expect(set).not.toHaveBeenCalled();
    });

    it('leaves a column with cards as it is when Auto is chosen again', () => {
      const active = current().project.statuses.filter((item) => item.category === 'active');
      const column = active.find((item) => countIn(board.get(), item.id) > 0)!;
      const set = vi.fn();
      const { onCollapse } = track(
        { statuses: active, auto: { on: () => true, set } },
        active,
        active.indexOf(column),
      );
      fireEvent.click(screen.getByRole('button', { name: `Folding for ${column.name}` }));
      fireEvent.click(choice('Auto'));
      expect(onCollapse).not.toHaveBeenCalled();
      expect(set).not.toHaveBeenCalled();
    });

    it('closes the choices on Escape, giving focus back to the button', async () => {
      const { button, set } = autoTrack();
      fireEvent.click(button);
      fireEvent.keyDown(choice('Open'), { key: 'Escape' });
      await waitFor(() => expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument());
      expect(button).toHaveFocus();
      expect(set).not.toHaveBeenCalled();
    });

    it('is gone while a card is held', () => {
      act(() => drag.set(heldCard));
      try {
        track({ auto: { on: () => false, set: vi.fn() } }, all, 1);
        expect(screen.queryByRole('button', { name: /^Folding for/ })).not.toBeInTheDocument();
      } finally {
        act(() => drag.set(null));
      }
    });
  });

  it('stays a plain track without folding, as on the workspace board', () => {
    render(<FlowTrack statuses={all} page={0} onTurn={vi.fn()} />);
    const nav = screen.getByRole('navigation', { name: 'Columns' });
    expect(
      within(nav)
        .getAllByRole('button')
        .map((button) => button.ariaLabel),
    ).toEqual(['Next, 0 tasks', 'Implementation, 0 tasks', 'Review, 0 tasks']);
    expect(within(nav).getAllByRole('button')[0]).not.toHaveAttribute('aria-expanded');
    expect(screen.queryByRole('button', { name: /^Collapse/ })).not.toBeInTheDocument();
  });

  it('counts each column on its segment, folded ones too, as the filter leaves them', () => {
    const { project } = current();
    const active = project.statuses.filter((status) => status.category === 'active');
    const [first, second] = active;
    const count = (id: string) => countIn(board.get(), id);
    const tasksIn = (id: string) => {
      const n = count(id);
      return `${n} ${n === 1 ? 'task' : 'tasks'}`;
    };
    const onTurn = vi.fn();
    const folding = { statuses: active, onCollapse: vi.fn(), onExpand: vi.fn() };
    render(
      <FlowTrack
        statuses={active.filter(({ id }) => id !== second!.id)}
        page={0}
        onTurn={onTurn}
        folding={folding}
      />,
    );
    const nav = screen.getByRole('navigation', { name: 'Columns' });
    const segment = within(nav).getByRole('button', { current: 'page' });
    expect(segment).toHaveAccessibleName(`${first!.name}, ${tasksIn(first!.id)}`);
    expect(segment).toHaveTextContent(String(count(first!.id)));
    const handle = within(nav).getByRole('button', { expanded: false });
    expect(handle).toHaveAccessibleName(`Expand ${second!.name} column, ${tasksIn(second!.id)}`);
    expect(handle).toHaveTextContent(String(count(second!.id)));

    // A search that matches nothing leaves every segment at none.
    act(() => setFilter({ query: 'zzzz-none' }));
    for (const button of within(nav).getAllByRole('button')) {
      expect(button).toHaveTextContent('0');
      expect(button.getAttribute('aria-label')).toMatch(/0 tasks$/);
    }
  });
});

describe('PhoneBoard', () => {
  const scrollTo = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    scrollTo.mockClear();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      value: scrollTo,
      configurable: true,
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    board.set(initialBoard(mockBoards()));
  });

  const pageCount = () => document.querySelectorAll('[data-pager] > [data-page]').length;

  it('skips a folded column, keeps the choice for the project and opens it again', async () => {
    const { project } = current();
    const active = project.statuses.filter((status) => status.category === 'active');
    render(<PhoneBoard />);
    expect(pageCount()).toBe(active.length);

    fireEvent.click(screen.getByRole('button', { name: `Folding for ${active[0]!.name}` }));
    act(() => {
      fireEvent.click(screen.getByRole('radio', { name: 'Fold' }));
    });
    expect(pageCount()).toBe(active.length - 1);
    expect(JSON.parse(localStorage.getItem(`throw-board-collapsed:${project.id}`)!)).toEqual([
      active[0]!.id,
    ]);
    // The next column takes the folded one's place.
    expect(
      within(screen.getByRole('navigation', { name: 'Columns' })).getByRole('button', {
        current: 'page',
      }),
    ).toHaveAccessibleName(new RegExp(`^${active[1]!.name}, \\d+ tasks?$`));

    act(() => {
      fireEvent.click(
        screen.getByRole('button', { name: new RegExp(`^Expand ${active[0]!.name} column, `) }),
      );
    });
    expect(pageCount()).toBe(active.length);
    expect(localStorage.getItem(`throw-board-collapsed:${project.id}`)).toBe('[]');
    // And the board turns to it.
    await waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: 'smooth' })),
    );
  });
});

describe('the closed count', () => {
  const DAY = 86_400_000;

  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      value: vi.fn(),
      configurable: true,
    });
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  const project = (id: string): Project => ({
    id,
    key: id.toUpperCase(),
    name: id,
    color: 'mint',
    icon: null,
    priorityNames: [],
    statuses: [
      { id: `${id}:doing`, name: 'Doing', category: 'active', isDefault: true, color: null },
      { id: `${id}:done`, name: 'Done', category: 'done', isDefault: true, color: null },
      { id: `${id}:dropped`, name: 'Dropped', category: 'cancelled', isDefault: true, color: null },
    ],
    tags: [],
  });

  let number = 0;
  const task = (
    projectId: string,
    title: string,
    status: 'doing' | 'done' | 'dropped',
    closedDaysAgo: number | null,
    parentId: string | null = null,
  ): Task => {
    number += 1;
    return {
      id: `${projectId}:task-${number}`,
      number,
      title,
      statusId: `${projectId}:${status}`,
      priority: 3,
      size: null,
      position: `a${number}`,
      primaryTagId: null,
      secondaryTagIds: [],
      parentId,
      closedAt: closedDaysAgo === null ? null : Date.now() - closedDaysAgo * DAY,
      projectId,
    };
  };

  /** Done today and long ago, cancelled, a closed subtask of an open parent, and open work. */
  const tasksOf = (id: string) => {
    const parent = task(id, 'Parent', 'doing', null);
    return [
      parent,
      task(id, 'Shipped today', 'done', 0),
      task(id, 'Shipped last year', 'done', 400),
      task(id, 'Dropped a month ago', 'dropped', 30),
      task(id, 'Closed subtask', 'done', 2, parent.id),
      task(id, 'Still open', 'doing', null),
    ];
  };

  const projectBoard = (): BoardData => ({ project: project('p'), tasks: tasksOf('p') });

  const workspaceBoard = (): BoardData => {
    const members = [project('a'), project('b')];
    return {
      project: {
        id: 'workspace:w',
        key: null,
        name: 'All projects',
        color: 'gray',
        icon: null,
        priorityNames: [],
        statuses: members.flatMap(({ statuses }) => statuses),
        tags: [],
        members,
      },
      tasks: [...tasksOf('a'), ...tasksOf('b')],
    };
  };

  const shown = () => {
    const button = screen.getByRole('button', { name: / closed\. Show closed tasks$/ });
    return Number(button.getAttribute('aria-label')!.match(/^\d+/)![0]);
  };

  /** What the desktop Closed rail counts for the same state. */
  const railCount = () => {
    const state = board.get();
    return zoneStatuses('closed', current(state).project.statuses).reduce(
      (sum, status) => sum + countIn(state, status.id),
      0,
    );
  };

  it('counts every closed task, done and cancelled, however long ago', () => {
    board.set(initialBoard([projectBoard()]));
    render(<PhoneBoard />);
    expect(shown()).toBe(3);
    expect(shown()).toBe(railCount());
  });

  it('counts closed subtasks only while subtasks show as cards', () => {
    board.set(initialBoard([projectBoard()]));
    render(<PhoneBoard />);
    expect(shown()).toBe(3);
    act(() => setSubtasksAsCards(true));
    expect(shown()).toBe(4);
    expect(shown()).toBe(railCount());
    act(() => setSubtasksAsCards(false));
    expect(shown()).toBe(3);
  });

  it('narrows with the board filter', () => {
    board.set(initialBoard([projectBoard()]));
    render(<PhoneBoard />);
    act(() => setFilter({ query: 'shipped' }));
    expect(shown()).toBe(2);
    expect(shown()).toBe(railCount());
  });

  it('counts every project on the workspace board', () => {
    board.set(initialBoard([workspaceBoard()]));
    render(<PhoneBoard />);
    expect(shown()).toBe(6);
    expect(shown()).toBe(railCount());
  });
});

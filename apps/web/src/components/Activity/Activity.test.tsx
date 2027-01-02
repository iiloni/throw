import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type {
  ActivityChange,
  ActivityEntry,
  Comment,
  Project,
  Task,
  TaskNotification,
} from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Motion keeps the `requestAnimationFrame` it finds on import, which fake timers set later would
// not reach. This one passes each call on to whichever is in place then, for `driveFrames`.
vi.hoisted(() => {
  const native = globalThis.requestAnimationFrame;
  const forward: typeof native = (callback) => {
    const current = globalThis.requestAnimationFrame;
    return (current === forward ? native : current)(callback);
  };
  globalThis.requestAnimationFrame = forward;
});

// The lists read the synced collections only through these modules, which open the device's
// database on import; the folding, reads and feed rules are tested where they live.
const synced = vi.hoisted(() => ({
  entries: [] as unknown[],
  comments: [] as unknown[],
  tasks: [] as unknown[],
  projects: [] as unknown[],
  localReady: true,
}));
vi.mock('@/lib/collections', () => ({
  signedInUserId: 'me',
  useActivity: () => synced.entries,
  useComments: () => synced.comments,
  useTasks: () => ({ tasks: synced.tasks, isLoading: false }),
  useProjects: () => ({ projects: synced.projects, isLoading: false }),
  useStatuses: () => ({ statuses: [], isLoading: false }),
  useLocalRowsReady: () => synced.localReady,
}));
vi.mock('@/lib/mentionables', () => ({ useAgent: () => null, useMentionables: () => [] }));
const calls = vi.hoisted(() => ({
  markRead: vi.fn(),
  mute: vi.fn(async () => {}),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));
vi.mock('@/lib/notificationsState', () => {
  const time = (value: string) => Date.parse(value);
  const isUnread = (row: TaskNotification) =>
    row.readAt === null || time(row.lastEventAt) > time(row.readAt);
  return {
    isUnread,
    unreadIn: (rows: TaskNotification[], scope: { workspaceId: string; projectId?: string }) =>
      rows
        .filter(
          (row) =>
            row.workspaceId === scope.workspaceId &&
            (scope.projectId === undefined || row.projectId === scope.projectId) &&
            isUnread(row),
        )
        .sort((a, b) => time(b.lastEventAt) - time(a.lastEventAt)),
    markNotificationRead: calls.markRead,
  };
});
vi.mock('@/lib/notificationSettings', () => ({ setProjectMuted: calls.mute }));
vi.mock('sonner', () => ({ toast: calls.toast }));
vi.mock('@/lib/media', () => ({ useDesktop: () => true, useMedia: () => true }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn(), toggle: vi.fn() } }));

const { UnreadList, muteProject } = await import('./UnreadList');
const { ActivityFeed } = await import('./ActivityFeed');
const { ActivityTabs, FiltersMenu } = await import('./ActivityControls');
const { buildActivityFeed } = await import('@/lib/activityFeed');

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = id(900);

const project = (n: number, name: string): Project => ({
  id: id(100 + n),
  workspaceId: WS,
  name,
  color: n === 1 ? 'teal' : 'amber',
  icon: null,
  position: `a${n}`,
  key: n === 1 ? 'INB' : 'OPS',
  priorityNames: ['', '', '', '', ''],
  deletedAt: null,
});
const projects = [project(1, 'Inbox'), project(2, 'Ops')];

const task = (n: number, projectN: number, title: string): Task => ({
  id: id(200 + n),
  workspaceId: WS,
  projectId: id(100 + projectN),
  number: n,
  title,
  description: null,
  descriptionVersion: null,
  statusId: id(300),
  priority: 3,
  size: null,
  position: 'a0',
  primaryTagId: null,
  parentId: null,
  closedAt: null,
  deletedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
});
const tasks = [task(1, 1, 'Answer the agent'), task(2, 1, 'Second thread'), task(3, 2, 'Deploy')];

const notification = (
  n: number,
  projectN: number,
  at: string,
  changes: Partial<TaskNotification> = {},
): TaskNotification => ({
  userId: 'me',
  taskId: id(200 + n),
  workspaceId: WS,
  projectId: id(100 + projectN),
  lastEventAt: at,
  readAt: null,
  eventCount: 1,
  kinds: ['comment'],
  hasMention: false,
  latestKind: 'comment',
  latestActor: { kind: 'agent', agentId: id(800), name: 'Orchestrator' },
  latestSummary: { taskKey: `${projectN === 1 ? 'INB' : 'OPS'}-${n}`, title: `Stored ${n}` },
  ...changes,
});

const rows = [
  notification(1, 1, '2026-12-13T10:00:00.000Z', {
    kinds: ['mention', 'status'],
    hasMention: true,
    eventCount: 3,
    latestKind: 'status',
    latestSummary: {
      taskKey: 'INB-1',
      title: 'Stored 1',
      status: { id: id(301), name: 'In Review', category: 'active' },
    },
  }),
  notification(2, 1, '2026-12-13T11:00:00.000Z'),
  notification(3, 2, '2026-12-13T09:00:00.000Z'),
  // Read through its latest event: not unread.
  notification(4, 2, '2026-12-12T09:00:00.000Z', { readAt: '2026-12-12T09:00:00.000Z' }),
];

function unreadList(overrides: Partial<Parameters<typeof UnreadList>[0]> = {}) {
  const props: Parameters<typeof UnreadList>[0] = {
    rows,
    workspaceId: WS,
    projectId: null,
    projects,
    tasks: new Map(tasks.map((row) => [row.id, row])),
    mutedProjectIds: [],
    openTaskId: null,
    loading: false,
    online: true,
    onOpen: vi.fn(),
    onShowOnBoard: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<UnreadList {...props} />) };
}

const rowLabels = () =>
  [...document.querySelectorAll('[data-activity-row] > button')].map((row) =>
    row.getAttribute('aria-label'),
  );

const NOW = new Date('2026-12-13T12:00:00.000Z');

/**
 * Hands the animation frames and their clock to the test, which draws them with `frames`. Cards
 * leave by painted frames, so waiting for one in real time depends on how fast the machine draws.
 */
function driveFrames() {
  vi.useFakeTimers({
    toFake: ['Date', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'],
    now: NOW,
  });
}

/** Draws `ms` of frames, React rendering after each as it would between them. */
async function frames(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) await act(async () => void vi.advanceTimersToNextFrame());
}

/** Longer than a card takes to leave, and its place to fold shut. */
const LEAVE_MS = 1000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  calls.markRead.mockClear();
  calls.mute.mockClear();
  calls.toast.mockClear();
  calls.toast.error.mockClear();
  Object.assign(synced, { entries: [], comments: [], tasks, projects, localReady: true });
});

afterEach(() => {
  cleanup();
  // Motion waits for a frame it asked for before it asks again: draw any left on the test's clock.
  vi.advanceTimersByTime(100);
  vi.useRealTimers();
});

describe('UnreadList', () => {
  it('shows one row per unread task, the latest first, with the live title', () => {
    unreadList();
    expect(rowLabels()).toEqual(['INB-2 Second thread', 'INB-1 Answer the agent', 'OPS-3 Deploy']);
  });

  it('stands the folded summary for changes the device does not hold yet, and marks a mention', () => {
    unreadList();
    const row = document.querySelector(`[data-activity-row="${id(201)}"]`) as HTMLElement;
    expect(row).toHaveAttribute('data-addressed', 'mention');
    expect(within(row).getByText('Mention')).toBeInTheDocument();
    expect(row.querySelector('[data-activity-summary]')).toHaveTextContent(
      'Mentioned you · Moved to In Review · 3 updates',
    );
    expect(within(row).getByText('Orchestrator')).toBeInTheDocument();
    // The project shows in its mark's tint and the key, not by name.
    expect(within(row).queryByText('Inbox')).toBeNull();
    // What happened, who and when describe the card's button, not only its title: when is
    // signed at the foot, after who, leaving the head to the title.
    expect(
      screen.getByRole('button', { name: 'INB-1 Answer the agent' }),
    ).toHaveAccessibleDescription(
      /^Mentioned you · Moved to In Review · 3 updates Orchestrator 2 hr\. ago$/,
    );
    expect(row.querySelector('time')?.closest('[data-card-byline]')).not.toBeNull();
  });

  const mixedHands = () => {
    const agent = { userId: 'me', viaTokenName: 'Orchestrator', viaAgentId: id(800) };
    synced.entries = [
      { ...entry(1, 1, '2026-12-13T09:00:00.000Z'), ...agent, changes: [titleChange, sizeChange] },
      // The reader's own change, and one before the task was last read, are not news.
      entry(2, 1, '2026-12-13T09:30:00.000Z'),
      { ...entry(3, 2, '2026-12-13T08:00:00.000Z'), ...agent },
    ];
    synced.comments = [comment(1, 1, '2026-12-13T09:45:00.000Z')];
    return [
      { ...rows[0]!, eventCount: 2 },
      notification(2, 1, '2026-12-13T11:00:00.000Z', { readAt: '2026-12-13T10:30:00.000Z' }),
    ];
  };
  const textOf = (element: Element) =>
    [...element.querySelectorAll('[data-activity-item]')].map((item) => item.textContent?.trim());

  it('tells unread activity as it happened, one hand’s burst on a task to a card, signed at its foot', () => {
    unreadList({ rows: mixedHands() });
    const cards = [...document.querySelectorAll(`[data-activity-row="${id(201)}"]`)];
    // The comment and the agent's change are two hands: two cards, newest first.
    expect(cards.map(textOf)).toEqual([['Looks good'], ['Title Old to New Size S']]);
    for (const card of cards) {
      expect(card.querySelectorAll('[data-card-byline]')).toHaveLength(1);
      expect(card.querySelector('[data-line-actor]')).toBeNull();
    }
    expect(cards[0]!.querySelector('[data-card-byline]')).toHaveTextContent(
      /^Another member · \d+ hr\. ago$/,
    );
    expect(cards[1]!.querySelector('[data-card-byline]')).toHaveTextContent(
      /^Orchestrator · \d+ hr\. ago$/,
    );
    // The mention is said once, on the task's newest card.
    expect(cards.map((card) => card.getAttribute('data-addressed'))).toEqual(['mention', null]);
    // Read since its only change: the folded summary stands for what the device cannot tell.
    const other = document.querySelector(`[data-activity-row="${id(202)}"]`) as HTMLElement;
    expect(other.querySelector('[data-activity-item]')).toBeNull();
    expect(other.querySelector('[data-activity-summary]')).toHaveTextContent('Commented');
  });

  it('goes on as the same card when a task’s changes arrive after its notification', () => {
    const { props, rerender } = unreadList();
    const before = document.querySelector(`[data-activity-row="${id(201)}"]`);
    expect(before!.querySelector('[data-activity-summary]')).not.toBeNull();
    rerender(<UnreadList {...props} rows={mixedHands()} />);
    const cards = document.querySelectorAll(`[data-activity-row="${id(201)}"]`);
    expect(cards).toHaveLength(2);
    // The card on screen tells the newest burst; a menu open on it would stay open.
    expect(cards[0]).toBe(before);
    expect(cards[0]!.querySelector('[data-activity-quote]')).toHaveTextContent('Looks good');
  });

  it('by task, names each hand at the start of its lines and all of them at the foot', () => {
    unreadList({ rows: mixedHands(), grouping: 'task' });
    const card = document.querySelector(`[data-activity-row="${id(201)}"]`) as HTMLElement;
    expect(textOf(card)).toEqual([
      'Another member · Looks good',
      'Orchestrator · Title Old to New Size S',
    ]);
    expect(card.querySelector('[data-activity-quote]')).toHaveTextContent('Looks good');
    const bylines = card.querySelectorAll('[data-card-byline]');
    expect(bylines).toHaveLength(1);
    expect(bylines[0]).toHaveTextContent(/^Another member and Orchestrator · \d+ hr\. ago$/);
    expect(card.querySelector('[data-activity-summary]')).toBeNull();
  });

  it('narrows to one project', () => {
    unreadList({ projectId: id(102) });
    expect(rowLabels()).toEqual(['OPS-3 Deploy']);
  });

  it('marks one task read through what it showed, and opens a row with the element it came from', () => {
    const { props } = unreadList();
    fireEvent.click(screen.getByRole('button', { name: 'Mark INB-2 read' }));
    // Through the event on screen, so one synced in since stays unread.
    const shown = rows.find((row) => row.taskId === id(202))!;
    expect(calls.markRead).toHaveBeenCalledWith(id(202), shown.lastEventAt);
    const row = screen.getByRole('button', { name: 'INB-1 Answer the agent' });
    fireEvent.click(row);
    // The whole card, which a phone's task screen grows out of and crossfades back into.
    const card = row.closest('[data-activity-row]');
    expect(card).toHaveAttribute('data-task-origin', rows[0]!.taskId);
    expect(card).toHaveAttribute('data-task-blend');
    expect(props.onOpen).toHaveBeenCalledWith(rows[0], card);
  });

  it('keeps the opened row while it is open, though reading it took it out of unread', async () => {
    driveFrames();
    const { props, rerender } = unreadList();
    fireEvent.click(screen.getByRole('button', { name: 'INB-2 Second thread' }));
    const read = rows.map((row) =>
      row.taskId === id(202) ? { ...row, readAt: row.lastEventAt } : row,
    );
    rerender(<UnreadList {...props} rows={read} openTaskId={id(202)} />);
    expect(rowLabels()).toEqual(['INB-2 Second thread', 'INB-1 Answer the agent', 'OPS-3 Deploy']);
    const kept = document.querySelector(`[data-activity-row="${id(202)}"]`);
    expect(kept).not.toHaveAttribute('data-unread');
    expect(screen.getByRole('button', { name: 'INB-2 Second thread' })).toHaveAttribute(
      'aria-current',
      'true',
    );
    expect(screen.queryByRole('button', { name: 'Mark INB-2 read' })).toBeNull();
    // Closed, it goes the way read rows go.
    rerender(<UnreadList {...props} rows={read} openTaskId={null} />);
    await frames(200);
    expect(document.querySelector(`[data-activity-row="${id(202)}"]`)).not.toBeNull();
    await frames(LEAVE_MS);
    expect(document.querySelector(`[data-activity-row="${id(202)}"]`)).toBeNull();
  });

  it('keeps telling what it told once read, though the read lands just before its last change', async () => {
    driveFrames();
    // One agent's burst, a comment and then a change, is one card, named after the comment.
    const agent = { userId: 'me', viaTokenName: 'Orchestrator', viaAgentId: id(800) };
    synced.comments = [{ ...comment(1, 1, '2026-12-13T09:00:00.000Z'), ...agent }];
    synced.entries = [{ ...entry(1, 1, '2026-12-13T09:00:00.030Z'), ...agent }];
    // The server's time for the task's last event falls a moment before the change's own.
    const unread = notification(1, 1, '2026-12-13T09:00:00.010Z', { eventCount: 2 });
    const { props, rerender } = unreadList({ rows: [unread] });
    const before = document.querySelector(`[data-activity-row="${id(201)}"]`);
    expect(textOf(before!)).toEqual(['Title Old to New', 'Looks good']);
    fireEvent.click(screen.getByRole('button', { name: 'INB-1 Answer the agent' }));
    rerender(
      <UnreadList
        {...props}
        rows={[{ ...unread, readAt: unread.lastEventAt }]}
        openTaskId={id(201)}
      />,
    );
    // The same card, telling the same, so the task's screen goes home to the one it left.
    await frames(LEAVE_MS);
    const after = document.querySelectorAll(`[data-activity-row="${id(201)}"]`);
    expect(after).toHaveLength(1);
    expect(after[0]).toBe(before);
    expect(textOf(after[0]!)).toEqual(['Title Old to New', 'Looks good']);
  });

  it('keeps a closed row until its task screen settles back into it, then lets it go', async () => {
    driveFrames();
    const { showTaskSurface } = await import('@/components/Board/taskTransition');
    const { props, rerender } = unreadList();
    fireEvent.click(screen.getByRole('button', { name: 'INB-2 Second thread' }));
    const read = rows.map((row) =>
      row.taskId === id(202) ? { ...row, readAt: row.lastEventAt } : row,
    );
    let settle = () => {};
    act(() => {
      settle = showTaskSurface();
    });
    rerender(<UnreadList {...props} rows={read} openTaskId={id(202)} />);
    // Back: the task screen is still closing into the card.
    rerender(<UnreadList {...props} rows={read} openTaskId={null} />);
    await frames(LEAVE_MS);
    expect(document.querySelector(`[data-activity-row="${id(202)}"]`)).not.toBeNull();
    act(() => settle());
    await frames(200);
    expect(document.querySelector(`[data-activity-row="${id(202)}"]`)).not.toBeNull();
    await frames(LEAVE_MS);
    expect(document.querySelector(`[data-activity-row="${id(202)}"]`)).toBeNull();
  });

  it('lets the last cards read leave before it says it is caught up', async () => {
    driveFrames();
    const { props, rerender } = unreadList();
    const caughtUp = rows.map((row) => ({ ...row, readAt: row.lastEventAt }));
    rerender(<UnreadList {...props} rows={caughtUp} />);
    expect(screen.queryByRole('heading', { name: 'You’re all caught up' })).toBeNull();
    expect(screen.getByRole('list', { name: 'Unread activity' })).toBeInTheDocument();
    await frames(200);
    expect(screen.queryByRole('heading', { name: 'You’re all caught up' })).toBeNull();
    expect(screen.getByRole('list', { name: 'Unread activity' })).toBeInTheDocument();
    await frames(LEAVE_MS);
    expect(screen.getByRole('heading', { name: 'You’re all caught up' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Unread activity' })).toBeNull();
  });

  it('is calm once caught up, and says it is loading before it knows', () => {
    const caughtUp = rows.map((row) => ({ ...row, readAt: row.lastEventAt }));
    const { rerender, props } = unreadList({ rows: caughtUp });
    expect(screen.getByRole('heading', { name: 'You’re all caught up' })).toBeInTheDocument();
    rerender(<UnreadList {...props} loading />);
    expect(screen.getByRole('status')).toHaveTextContent('Loading activity…');
  });

  it('waits for the changes it tells, so its cards do not all grow at once', () => {
    synced.localReady = false;
    const { rerender, props } = unreadList();
    expect(screen.getByRole('status')).toHaveTextContent('Loading activity…');
    synced.localReady = true;
    rerender(<UnreadList {...props} />);
    expect(rowLabels()).toHaveLength(3);
  });
});

describe('UnreadList, compact (THR-280)', () => {
  it('draws the same cards, narrower, in the same order', () => {
    unreadList({ compact: true });
    expect(rowLabels()).toEqual(['INB-2 Second thread', 'INB-1 Answer the agent', 'OPS-3 Deploy']);
    const row = document.querySelector(`[data-activity-row="${id(201)}"]`) as HTMLElement;
    expect(row).toHaveAttribute('data-compact');
    expect(row.querySelector('[data-activity-summary]')).toHaveTextContent(
      'Mentioned you · Moved to In Review · 3 updates',
    );
    expect(within(row).getByText('Orchestrator')).toBeInTheDocument();
    expect(within(row).getByText('INB-1')).toBeInTheDocument();
    // The project shows in its mark's tint and the key, not by name.
    expect(within(row).queryByText('Inbox')).toBeNull();
  });

  it('keeps its actions over the row’s end until a pointer or keyboard focus reaches it', () => {
    const { props } = unreadList({ compact: true });
    const row = document.querySelector(`[data-activity-row="${id(202)}"]`) as HTMLElement;
    const actions = row.querySelector('[data-row-actions]') as HTMLElement;
    // For a mouse, a glass pill over the title's end, which runs on to the card's.
    expect(actions).toHaveClass('opacity-0', 'group-hover/row:opacity-100', 'pointer-fine:glass');
    expect(row.querySelector('[data-card-title]')!.parentElement!.className).not.toMatch(
      /(^| )pr-/,
    );
    // A click's focus does not show them; the keyboard's does.
    expect(actions.className).not.toContain('focus-within');
    expect(actions).toHaveClass('group-has-[:focus-visible]/row:opacity-100');
    // A touch screen has no resting pointer: they show there.
    expect(actions).toHaveClass('pointer-coarse:opacity-100');
    fireEvent.click(within(actions).getByRole('button', { name: 'Mark INB-2 read' }));
    const shown = rows.find((item) => item.taskId === id(202))!;
    expect(calls.markRead).toHaveBeenCalledWith(id(202), shown.lastEventAt);
    expect(props.onOpen).not.toHaveBeenCalled();
  });

  it('floats the page’s actions as the sidebar’s for a mouse, and keeps them in place for a touch', () => {
    unreadList();
    const row = document.querySelector(`[data-activity-row="${id(202)}"]`) as HTMLElement;
    const actions = row.querySelector('[data-row-actions]') as HTMLElement;
    expect(actions).toHaveClass('opacity-0', 'group-hover/row:opacity-100', 'pointer-fine:glass');
    expect(actions).toHaveClass('pointer-coarse:opacity-100');
    // The head keeps room for them only where they always show.
    const head = row.querySelector('[data-card-title]')!.parentElement!;
    expect(head).toHaveClass('pointer-coarse:pr-[4.25rem]');
    expect(head.className).not.toMatch(/(^| )pr-/);
  });

  it('keeps the opened row, read, as the full list does', () => {
    const { props, rerender } = unreadList({ compact: true });
    fireEvent.click(screen.getByRole('button', { name: 'INB-1 Answer the agent' }));
    const read = rows.map((row) =>
      row.taskId === id(201) ? { ...row, readAt: row.lastEventAt } : row,
    );
    rerender(<UnreadList {...props} rows={read} openTaskId={id(201)} />);
    const kept = document.querySelector(`[data-activity-row="${id(201)}"]`);
    expect(kept).not.toHaveAttribute('data-unread');
    expect(screen.getByRole('button', { name: 'INB-1 Answer the agent' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });
});

describe('muteProject', () => {
  it('mutes a project with a way to undo it', async () => {
    muteProject(projects[0]!, true);
    expect(calls.mute).toHaveBeenCalledWith(id(101), true);
    await act(async () => {});
    expect(calls.toast).toHaveBeenCalledWith(
      'Inbox muted',
      expect.objectContaining({ action: expect.objectContaining({ label: 'Undo' }) }),
    );
    const options = calls.toast.mock.calls[0]![1] as { action: { onClick: () => void } };
    options.action.onClick();
    expect(calls.mute).toHaveBeenLastCalledWith(id(101), false);
  });

  it('says so when the server cannot be reached', async () => {
    calls.mute.mockRejectedValueOnce(new Error('offline'));
    muteProject(projects[1]!, true);
    await act(async () => {});
    expect(calls.toast.error).toHaveBeenCalledWith('Could not mute Ops. Try again.');
  });
});

describe('FiltersMenu', () => {
  const options = (...labels: string[]) =>
    labels.map((label, index) => ({ value: index ? label.toLowerCase() : 'all', label }));

  it('counts the filters narrowing the list, never the grouping, and changes one from its row', async () => {
    const onKind = vi.fn();
    const onClear = vi.fn();
    render(
      <FiltersMenu
        onClear={onClear}
        choices={[
          {
            label: 'Project',
            value: 'all',
            options: options('All projects', 'Ops'),
            onChange: vi.fn(),
          },
          {
            label: 'Changes',
            value: 'status',
            options: options('All changes', 'Status', 'Comments'),
            onChange: onKind,
          },
          {
            label: 'Group',
            value: 'task',
            options: options('As it happened', 'Task'),
            onChange: vi.fn(),
            filter: false,
          },
        ]}
      />,
    );
    const button = screen.getByRole('button', { name: 'Filters, 1 on' });
    fireEvent.keyDown(button, { key: 'Enter' });
    const changes = await screen.findByRole('menuitem', { name: /Changes\s*Status/ });
    expect(screen.getByRole('menuitem', { name: /Group\s*Task/ })).toBeInTheDocument();
    fireEvent.keyDown(changes, { key: 'ArrowRight' });
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Comments' }));
    expect(onKind).toHaveBeenCalledWith('comments');
    fireEvent.keyDown(button, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Clear filters' }));
    expect(onClear).toHaveBeenCalledOnce();
  });

  it('names no count, and offers no clearing, while nothing narrows', async () => {
    render(
      <FiltersMenu
        onClear={vi.fn()}
        choices={[
          {
            label: 'Project',
            value: 'all',
            options: options('All projects', 'Ops'),
            onChange: vi.fn(),
          },
        ]}
      />,
    );
    const button = screen.getByRole('button', { name: 'Filters' });
    fireEvent.keyDown(button, { key: 'Enter' });
    await screen.findByRole('menuitem', { name: /Project/ });
    expect(screen.queryByRole('menuitem', { name: 'Clear filters' })).toBeNull();
  });
});

describe('ActivityTabs', () => {
  it('counts unread tasks on Unread and switches tabs', () => {
    const onTab = vi.fn();
    render(<ActivityTabs tab="unread" unread={4} onTab={onTab} />);
    const unread = screen.getByRole('tab', { name: 'Unread' });
    expect(unread).toHaveAttribute('aria-selected', 'true');
    expect(unread).toHaveAttribute('aria-description', '4 tasks with unread activity');
    expect(unread).toHaveTextContent('Unread4');
    fireEvent.click(unread);
    expect(onTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    expect(onTab).toHaveBeenCalledWith('all');
  });

  it('names the sidebar’s list as its panel, in the smaller pair', () => {
    render(<ActivityTabs tab="all" unread={2} onTab={vi.fn()} panel="side" compact />);
    const all = screen.getByRole('tab', { name: 'All' });
    expect(all).toHaveAttribute('aria-controls', 'side');
    expect(screen.getByRole('tablist')).toHaveClass('h-8');
  });

  it('is one tab stop, the arrows choosing, naming the list as its panel', () => {
    const onTab = vi.fn();
    render(<ActivityTabs tab="unread" unread={0} onTab={onTab} />);
    const unread = screen.getByRole('tab', { name: 'Unread' });
    const all = screen.getByRole('tab', { name: 'All' });
    expect(unread).toHaveAttribute('tabindex', '0');
    expect(all).toHaveAttribute('tabindex', '-1');
    expect(all).toHaveAttribute('aria-controls', 'activity-panel');
    unread.focus();
    fireEvent.keyDown(unread, { key: 'ArrowRight' });
    expect(onTab).toHaveBeenCalledWith('all');
    expect(all).toHaveFocus();
    onTab.mockClear();
    fireEvent.keyDown(all, { key: 'Home' });
    expect(onTab).not.toHaveBeenCalled();
    expect(unread).toHaveFocus();
  });
});

const titleChange: ActivityChange = {
  field: 'title',
  previous: 'Old',
  requested: 'New',
  applied: true,
};
const sizeChange: ActivityChange = { field: 'size', previous: null, requested: 2, applied: true };
const entry = (n: number, taskN: number, at: string, userId = 'me'): ActivityEntry => ({
  id: id(400 + n),
  workspaceId: WS,
  projectId: tasks[taskN - 1]!.projectId,
  taskId: id(200 + taskN),
  userId,
  viaTokenName: null,
  viaAgentId: null,
  kind: 'updated',
  changes: [titleChange],
  createdAt: at,
});
const comment = (n: number, taskN: number, at: string): Comment => ({
  id: id(500 + n),
  workspaceId: WS,
  projectId: tasks[taskN - 1]!.projectId,
  taskId: id(200 + taskN),
  userId: 'other',
  viaTokenName: null,
  viaAgentId: null,
  replyToId: null,
  body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Looks good', styles: {} }] }],
  createdAt: at,
  editedAt: null,
});

describe('ActivityFeed', () => {
  const page = (limit?: number) =>
    buildActivityFeed(
      {
        entries: [entry(1, 1, '2026-12-13T10:00:00.000Z'), entry(2, 3, '2026-12-12T08:00:00.000Z')],
        comments: [comment(1, 2, '2026-12-13T11:00:00.000Z')],
        tasks,
        projects,
        mentionables: [],
        currentUserId: 'me',
      },
      WS,
      undefined,
      { limit },
    );

  function feed(overrides: Partial<Parameters<typeof ActivityFeed>[0]> = {}) {
    const props: Parameters<typeof ActivityFeed>[0] = {
      page: page(),
      statuses: [],
      filtered: false,
      loading: false,
      openTaskId: null,
      onLoadMore: vi.fn(),
      onClearFilters: vi.fn(),
      onOpen: vi.fn(),
      ...overrides,
    };
    return { props, ...render(<ActivityFeed {...props} />) };
  }

  it('groups the workspace’s activity under the day it happened, newest first', () => {
    feed();
    const days = [...document.querySelectorAll('[data-activity-day]')];
    expect(days.map((day) => day.getAttribute('aria-label'))).toEqual(['Today', 'Yesterday']);
    expect(
      [...days[0]!.querySelectorAll('[data-activity-item]')].map((item) =>
        item.getAttribute('data-activity-kind'),
      ),
    ).toEqual(['comments', 'other']);
    expect(within(days[0] as HTMLElement).getByText('Looks good')).toBeInTheDocument();
    expect(within(days[1] as HTMLElement).getByText('Deploy')).toBeInTheDocument();
  });

  it('opens a row’s task, and loads more on request', () => {
    const { props } = feed({ page: page(1) });
    fireEvent.click(screen.getByText('Second thread'));
    expect(props.onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'comment', task: expect.objectContaining({ id: id(202) }) }),
      expect.any(HTMLElement),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(props.onLoadMore).toHaveBeenCalled();
  });

  const feedOf = (entries: ActivityEntry[], comments: Comment[] = []) =>
    buildActivityFeed(
      { entries, comments, tasks, projects, mentionables: [], currentUserId: 'me' },
      WS,
    );

  it('tells activity as it happened, a hand’s burst on a task as one card signed at its foot', () => {
    const { props } = feed({
      page: feedOf(
        [
          entry(1, 1, '2026-12-13T10:04:00.000Z'),
          entry(2, 1, '2026-12-13T10:01:00.000Z'),
          entry(3, 1, '2026-12-13T08:00:00.000Z'),
        ],
        [comment(1, 1, '2026-12-13T09:00:00.000Z')],
      ),
    });
    const cards = [...document.querySelectorAll('[data-activity-card]')];
    // The reader's burst, another member's comment, then the reader again hours before.
    expect(cards.map((card) => card.querySelectorAll('[data-activity-item]').length)).toEqual([
      2, 1, 1,
    ]);
    for (const card of cards) expect(card.querySelectorAll('[data-card-byline]')).toHaveLength(1);
    expect(cards[0]!.querySelector('[data-card-byline]')).toHaveTextContent(/^You · 10:04/);
    expect(cards[1]!.querySelector('[data-card-byline]')).toHaveTextContent(/^Another member · /);
    fireEvent.click(
      within(cards[0] as HTMLElement).getByRole('button', { name: 'INB-1 Answer the agent' }),
    );
    expect(props.onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ id: id(401) }),
      expect.any(HTMLElement),
    );
  });

  it('by task, gathers a task’s changes of a day into one card, naming each hand in its lines', () => {
    feed({
      grouping: 'task',
      page: feedOf(
        [
          entry(1, 1, '2026-12-13T10:04:00.000Z'),
          entry(2, 1, '2026-12-13T10:01:00.000Z'),
          entry(3, 1, '2026-12-13T08:00:00.000Z'),
        ],
        [comment(1, 1, '2026-12-13T09:00:00.000Z')],
      ),
    });
    const cards = [...document.querySelectorAll('[data-activity-card]')];
    expect(cards).toHaveLength(1);
    expect(
      [...cards[0]!.querySelectorAll('[data-line-actor]')].map((label) => label.textContent),
    ).toEqual(['You', 'Another member', 'You']);
    expect(cards[0]!.querySelectorAll('[data-card-byline]')).toHaveLength(1);
    expect(cards[0]!.querySelector('[data-card-byline]')).toHaveTextContent(
      /^You and Another member · 10:04/,
    );
  });

  it('draws narrower cards in the sidebar, the same items and the same opening', () => {
    const { props } = feed({ compact: true });
    expect(document.querySelectorAll('[data-activity-item]')).toHaveLength(3);
    const cards = [...document.querySelectorAll('[data-activity-card]')];
    expect(cards).toHaveLength(3);
    for (const card of cards) expect(card).toHaveAttribute('data-compact');
    fireEvent.click(screen.getByText('Looks good'));
    expect(props.onOpen).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'comment' }),
      expect.any(HTMLElement),
    );
  });

  it('offers to clear filters that leave nothing', () => {
    const empty = { items: [], total: 0, hasMore: false };
    const { props } = feed({ page: empty, filtered: true });
    expect(screen.getByRole('heading', { name: 'Nothing matches' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(props.onClearFilters).toHaveBeenCalled();
  });
});

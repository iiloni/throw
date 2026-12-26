import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Project, Status, Task } from '@throw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskPaneExpandContext, TaskPaneWidthContext } from '@/components/Board/taskMotionContext';
import { TaskDetails } from './TaskDetails';

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const fake = vi.hoisted(() => ({
  trashTask: vi.fn(),
  restoreTask: vi.fn(),
  leaveTask: vi.fn(),
  hapticsWarning: vi.fn(),
  hapticsSuccess: vi.fn(),
  toast: vi.fn(),
  autoClear: vi.fn(),
}));
const synced = vi.hoisted(() => ({
  githubLinks: [] as unknown[],
  comments: [] as unknown[],
  files: [] as unknown[],
  previews: new Map<string, unknown>(),
}));

vi.mock('sonner', () => ({ toast: fake.toast }));
vi.mock('@/lib/tasks', () => ({
  createTask: vi.fn(),
  restoreTask: fake.restoreTask,
  sendTask: vi.fn(),
  trashTask: fake.trashTask,
}));
vi.mock('@/lib/haptics', () => ({
  haptics: {
    warning: fake.hapticsWarning,
    success: fake.hapticsSuccess,
    toggle: vi.fn(),
    selection: vi.fn(),
  },
}));
vi.mock('@/lib/collections', () => ({
  useTags: () => ({ tags: [], isLoading: false }),
  useTaskTags: () => ({ taskTags: [], isLoading: false }),
  useTaskGithubLinksOf: () => ({ links: synced.githubLinks, isLoading: false }),
  useTaskComments: () => ({ comments: synced.comments, isLoading: false }),
  useLinkPreviews: () => synced.previews,
  useGithubReleases: () => ({ releases: [], isLoading: false }),
  useTaskGithubReleasesOf: () => ({ bindings: [], isLoading: false }),
  useTaskReminder: () => undefined,
}));
vi.mock('@/lib/attachments', () => ({
  addAttachment: vi.fn(),
  removeAttachmentWithUndo: vi.fn(),
  renameAttachment: vi.fn(),
  retryAttachment: vi.fn(),
  useAttachmentSource: () => ({ url: null, state: 'unavailable', retry: vi.fn() }),
  useTaskAttachments: () => ({ attachments: synced.files, isLoading: false }),
}));
vi.mock('@/lib/notificationsState', () => ({ useAutoClearNotification: fake.autoClear }));
vi.mock('@/lib/githubLinks', async (original) => ({
  ...(await original<typeof import('@/lib/githubLinks')>()),
  useGithubRepositories: () => [],
}));
vi.mock('@/components/Board/state', () => ({
  board: { use: () => ({ taskTrail: [], openTaskId: 'task-1' }) },
  canOpenTask: () => true,
  current: () => ({ project: { id: 'project-1', statuses: [] }, tasks: [], hiddenTasks: [] }),
  leaveTask: fake.leaveTask,
  openNewSubtask: vi.fn(),
  openSubtask: vi.fn(),
  update: vi.fn(),
}));
vi.mock('@/components/Board/TaskView', () => ({
  cardSurface: '',
  TaskTitle: ({ task }: { task: { title: string } }) => <h1>{task.title}</h1>,
}));
vi.mock('@/components/TaskRelations/TaskRelations', () => ({
  TaskRelations: () => null,
  useRelationGroups: () => ({ groups: [], isLoading: false }),
}));
vi.mock('./TaskDescription', () => ({ TaskDescription: () => null }));
vi.mock('./TaskDrawer', () => ({ TaskDrawer: () => null }));
vi.mock('./TaskTimeline', () => ({
  TaskRefusalNotice: () => null,
  // The Links tab, where narrow panes and phones list a task's links.
  TaskTimeline: ({
    links,
  }: {
    links?: { inTabs: boolean; count: number; content: import('react').ReactNode };
  }) => (links?.inTabs ? <div data-links-tab={links.count}>{links.content}</div> : null),
}));

const project: Project = {
  id: 'project-1',
  workspaceId: 'workspace-1',
  name: 'Alpha',
  key: 'ALP',
  color: 'teal',
  icon: null,
  position: 'a0',
  priorityNames: ['', '', '', '', ''],
  deletedAt: null,
};

const statuses: Status[] = [
  {
    id: 'status-1',
    workspaceId: 'workspace-1',
    projectId: 'project-1',
    name: 'Working',
    category: 'active',
    position: 'a0',
    isDefault: true,
  },
];

const baseTask: Task = {
  id: 'task-1',
  workspaceId: 'workspace-1',
  projectId: 'project-1',
  title: 'Ship the fix',
  number: 7,
  description: null,
  descriptionVersion: null,
  statusId: 'status-1',
  priority: 3,
  size: null,
  position: 'a0',
  parentId: null,
  primaryTagId: null,
  closedAt: null,
  deletedAt: null,
  createdAt: '2026-10-15T00:00:00Z',
};

beforeEach(() => {
  for (const mock of Object.values(fake)) mock.mockReset();
  synced.githubLinks = [];
  synced.comments = [];
  synced.files = [];
  synced.previews = new Map();
});

afterEach(() => {
  cleanup();
});

it('trashes the task, closes the view, and offers an Undo toast', () => {
  render(<TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />);

  fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }));

  expect(fake.trashTask).toHaveBeenCalledWith('task-1');
  expect(fake.hapticsWarning).toHaveBeenCalledTimes(1);
  expect(fake.leaveTask).toHaveBeenCalledTimes(1);
  expect(fake.toast).toHaveBeenCalledWith(
    'ALP-7 moved to the trash',
    expect.objectContaining({
      action: expect.objectContaining({ label: 'Undo' }),
    }),
  );

  const options = fake.toast.mock.calls[0]?.[1] as { action: { onClick: () => void } };
  options.action.onClick();
  expect(fake.restoreTask).toHaveBeenCalledWith('task-1');
  expect(fake.hapticsSuccess).toHaveBeenCalledTimes(1);
});

it('reads the task’s activity notification while it is open', () => {
  render(<TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />);
  expect(fake.autoClear).toHaveBeenCalledWith('task-1', true);
});

it('leaves a task’s activity unread while another task is the open one', () => {
  const parent = { ...baseTask, id: 'task-0' };
  render(<TaskDetails task={parent} project={project} statuses={statuses} tasks={[parent]} />);
  expect(fake.autoClear).toHaveBeenCalledWith('task-0', false);
});

it('uses a generic toast label when the task has no identifier yet', () => {
  const pending = { ...baseTask, number: null };
  render(<TaskDetails task={pending} project={project} statuses={statuses} tasks={[pending]} />);

  fireEvent.click(screen.getByRole('button', { name: 'Move to trash' }));

  expect(fake.toast).toHaveBeenCalledWith(
    'Task moved to the trash',
    expect.objectContaining({
      action: expect.objectContaining({ label: 'Undo' }),
    }),
  );
});

it('restores an already-trashed task in place without closing', () => {
  const trashed = { ...baseTask, deletedAt: '2026-10-16T00:00:00Z' };
  render(<TaskDetails task={trashed} project={project} statuses={statuses} tasks={[trashed]} />);

  expect(screen.getByText('This task is in the trash. Restore it from the toolbar.')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Restore task' }));

  expect(fake.restoreTask).toHaveBeenCalledWith('task-1');
  expect(fake.hapticsSuccess).toHaveBeenCalledTimes(1);
  expect(fake.leaveTask).not.toHaveBeenCalled();
  expect(fake.toast).not.toHaveBeenCalled();
});

it('floats a phone task’s toolbars over its full-height scroll and blurs its scrolled edges', () => {
  const { container } = render(
    <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} phone />,
  );
  const header = container.querySelector<HTMLElement>('[data-task-header]')!;
  expect(header).toHaveClass('absolute', 'top-0', 'pointer-events-none');
  for (const name of ['Task navigation', 'Task trash'])
    expect(screen.getByRole('toolbar', { name })).toHaveClass('pointer-events-auto');
  // The scroll starts at the screen's top edge, and the title rests below the toolbars.
  expect(container.firstElementChild).not.toHaveClass('pt-[var(--safe-top)]');
  const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  expect(viewport).toHaveClass('scroll-pt-[calc(var(--safe-top)+4.5rem)]');

  const top = container.querySelector<HTMLElement>('[data-task-top-blur]')!;
  const bottom = container.querySelector<HTMLElement>('[data-task-bottom-blur]')!;
  expect(top).toHaveClass('page-top-blur', 'pointer-events-none');
  expect(bottom).toHaveClass('page-bottom-blur', 'pointer-events-none');
  const scrollTo = (scrollTop: number) =>
    act(() => {
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 2000 });
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 500 });
      viewport.scrollTop = scrollTop;
      viewport.dispatchEvent(new Event('scroll'));
    });
  scrollTo(0);
  expect(top.style.opacity).toBe('0');
  expect(bottom.style.opacity).toBe('1');
  scrollTo(700);
  expect(top.style.opacity).toBe('1');
  expect(bottom.style.opacity).toBe('1');
  scrollTo(1500);
  expect(top.style.opacity).toBe('1');
  expect(bottom.style.opacity).toBe('0');
});

it('keeps the desktop pane’s toolbars above its card, with no edge blurs', () => {
  const { container } = render(
    <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />,
  );
  expect(container.querySelector('[data-task-header]')).not.toHaveClass('absolute');
  expect(container.querySelector('[data-task-top-blur]')).toBeNull();
  expect(container.querySelector('[data-task-bottom-blur]')).toBeNull();
});

it('offers a long desktop task the jump to its end, in its card, until it is there', async () => {
  const { container } = render(
    <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />,
  );
  const card = container.querySelector<HTMLElement>('[data-task-card]')!;
  const viewport = card.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
  const scrollAt = (scrollTop: number) =>
    act(() => {
      Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 2000 });
      Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 500 });
      viewport.scrollTop = scrollTop;
      viewport.dispatchEvent(new Event('scroll'));
    });
  // A short task, or one read to its end, offers nothing.
  expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();
  scrollAt(1500);
  expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull();

  scrollAt(200);
  const jump = screen.getByRole('button', { name: 'Scroll to bottom' });
  expect(card).toContainElement(jump);
  // The caret stays clear of it.
  expect(viewport).toHaveClass('scroll-pb-20');
  fireEvent.click(jump);
  // Both springs take most of the second that `waitFor` gives by itself, also on an idle machine.
  const springs = { timeout: 3000 };
  await waitFor(() => expect(viewport.scrollTop).toBe(1500), springs);

  scrollAt(1500);
  await waitFor(
    () => expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).toBeNull(),
    springs,
  );
  expect(viewport).not.toHaveClass('scroll-pb-20');
});

it('expands the desktop task from beside Back, and from its shortcut', () => {
  const toggle = vi.fn();
  const { rerender } = render(
    <TaskPaneExpandContext value={{ expanded: false, toggle }}>
      <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />
    </TaskPaneExpandContext>,
  );
  const navigation = screen.getByRole('toolbar', { name: 'Task navigation' });
  const expand = screen.getByRole('button', { name: 'Expand task' });
  expect(navigation).toContainElement(expand);
  // Beside Back, before the breadcrumb.
  expect(navigation.querySelector('button')).toHaveAccessibleName('Back to the board');
  expect(expand.previousElementSibling).toHaveAccessibleName('Back to the board');
  fireEvent.click(expand);
  expect(toggle).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(window, { key: 'f' });
  expect(toggle).toHaveBeenCalledTimes(2);

  // Expanded, it names what it gives back.
  rerender(
    <TaskPaneExpandContext value={{ expanded: true, toggle }}>
      <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />
    </TaskPaneExpandContext>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Show the board' }));
  expect(toggle).toHaveBeenCalledTimes(3);
});

it('offers no expansion on a phone, or with no board to expand over', () => {
  const toggle = vi.fn();
  const { unmount } = render(
    <TaskPaneExpandContext value={{ expanded: false, toggle }}>
      <TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} phone />
    </TaskPaneExpandContext>,
  );
  expect(screen.queryByRole('button', { name: 'Expand task' })).toBeNull();
  fireEvent.keyDown(window, { key: 'f' });
  expect(toggle).not.toHaveBeenCalled();
  unmount();
  render(<TaskDetails task={baseTask} project={project} statuses={statuses} tasks={[baseTask]} />);
  expect(screen.queryByRole('button', { name: 'Expand task' })).toBeNull();
});

const paragraph = (...content: object[]) => [{ type: 'paragraph', content, children: [] }];
const linkTo = (href: string) => ({
  type: 'link',
  href,
  content: [{ type: 'text', text: href, styles: {} }],
});
const linkedTask: Task = {
  ...baseTask,
  description: paragraph(
    linkTo('https://example.com/spec'),
    linkTo('https://github.com/iiloni/throw/pull/9'),
  ),
};

it('puts the web links of a task’s text in a wide pane’s side column, past its GitHub links', () => {
  synced.githubLinks = [linkedGithub()];
  synced.comments = [
    {
      id: 'comment-1',
      workspaceId: 'workspace-1',
      projectId: 'project-1',
      taskId: 'task-1',
      userId: 'user-1',
      viaTokenName: null,
      replyToId: null,
      body: paragraph({ type: 'text', text: 'Also https://docs.example.org/guide', styles: {} }),
      createdAt: '2026-10-16T00:00:00Z',
      editedAt: null,
    },
  ];
  synced.previews = new Map([
    [
      'https://example.com/spec',
      {
        workspaceId: 'workspace-1',
        url: 'https://example.com/spec',
        status: 'ready',
        title: 'The spec',
        description: null,
        siteName: 'Example',
        imageHash: null,
        imageWidth: null,
        imageHeight: null,
        iconHash: null,
        hue: 140,
        fetchedAt: '2026-10-15T00:00:00Z',
      },
    ],
  ]);
  const { container } = render(
    <TaskPaneWidthContext.Provider value={800}>
      <TaskDetails task={linkedTask} project={project} statuses={statuses} tasks={[linkedTask]} />
    </TaskPaneWidthContext.Provider>,
  );
  const column = container.querySelector<HTMLElement>('[data-task-column]')!;
  expect(column.getAttribute('aria-hidden')).toBeNull();
  // In document order: the GitHub link first, then the web links in reading order.
  const items = [
    ...column.querySelectorAll<HTMLElement>('[data-github-link], [data-link-card]'),
  ].map((item) => item.dataset.linkCard ?? 'github');
  expect(items).toEqual(['github', 'https://example.com/spec', 'https://docs.example.org/guide']);
  expect(screen.getByRole('article', { name: 'The spec' }).dataset.linkHue).toBe('140');
});

it('keeps the side column shut for a task whose only link is its own pull request', () => {
  synced.githubLinks = [];
  const task: Task = {
    ...baseTask,
    description: paragraph(linkTo('https://github.com/iiloni/throw/pull/9')),
  };
  const { container, rerender } = render(
    <TaskPaneWidthContext.Provider value={800}>
      <TaskDetails task={task} project={project} statuses={statuses} tasks={[task]} />
    </TaskPaneWidthContext.Provider>,
  );
  // Before the pull request is linked its address is a web link and opens the column.
  expect(container.querySelector('[data-task-column]')?.getAttribute('aria-hidden')).toBeNull();
  synced.githubLinks = [linkedGithub()];
  rerender(
    <TaskPaneWidthContext.Provider value={800}>
      <TaskDetails task={task} project={project} statuses={statuses} tasks={[task]} />
    </TaskPaneWidthContext.Provider>,
  );
  expect(container.querySelectorAll('[data-link-card]')).toHaveLength(0);
});

function linkedGithub() {
  return {
    id: 'link-2',
    workspaceId: 'workspace-1',
    projectId: 'project-1',
    taskId: 'task-1',
    repo: 'iiloni/throw',
    kind: 'pr',
    number: 9,
    url: 'https://github.com/iiloni/throw/pull/9',
    title: 'The fix',
    state: 'open',
    reviewDecision: null,
    checksSummary: null,
    branch: null,
    mergeCommitSha: null,
    mergedAt: null,
    createdAt: '2026-10-15T00:00:00Z',
    updatedAt: '2026-10-15T00:00:00Z',
  };
}

it('lists a phone task’s web links in its Links tab', () => {
  const { container } = render(
    <TaskDetails
      task={linkedTask}
      project={project}
      statuses={statuses}
      tasks={[linkedTask]}
      phone
    />,
  );
  const tab = container.querySelector<HTMLElement>('[data-links-tab]')!;
  expect(tab.dataset.linksTab).toBe('2');
  expect(
    [...tab.querySelectorAll<HTMLElement>('[data-link-card]')].map((card) => card.dataset.linkCard),
  ).toEqual(['https://example.com/spec', 'https://github.com/iiloni/throw/pull/9']);
  expect(container.querySelector('[data-task-column]')).toBeNull();
});

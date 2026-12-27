import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { Comment, Project, Status, Task } from '@throw/shared';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskPaneWidthContext } from '@/components/Board/taskMotionContext';
import { storeCommentDraft, storeCommentReply, useCommentReply } from '@/lib/commentDrafts';
import { clearStagedFiles, stageChecked, stageFiles } from '@/lib/stagedFiles';
import { TaskDetails } from './TaskDetails';

/**
 * The comment a reply answers, as the task's timeline moves between its two copies: in the card,
 * and in the pane of its own that a wide task has. Both are there while one takes over.
 */

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

// jsdom has none, and the composer's caret is brought into view with it.
Element.prototype.scrollIntoView = vi.fn();

const synced = vi.hoisted(() => ({ timeline: [] as unknown[] }));
const fake = vi.hoisted(() => ({
  addFiles: vi.fn(),
  written: (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }],
}));
const { written } = fake;

vi.mock('@/lib/collections', () => ({
  signedInUserId: 'me',
  useTags: () => ({ tags: [], isLoading: false }),
  useTaskTags: () => ({ taskTags: [], isLoading: false }),
  useTaskGithubLinksOf: () => ({ links: [], isLoading: false }),
  useTaskComments: () => ({ comments: [], isLoading: false }),
  useLinkPreviews: () => new Map(),
  useGithubReleases: () => ({ releases: [], isLoading: false }),
  useTaskGithubReleasesOf: () => ({ bindings: [], isLoading: false }),
  useTaskReminder: () => undefined,
  useTaskTimeline: () => ({ timeline: synced.timeline, isLoading: false }),
  useTaskCommentReactions: () => new Map(),
}));
vi.mock('@/lib/media', () => ({ useDesktop: () => true, useMedia: () => false }));
vi.mock('@/lib/tasks', () => ({
  createTask: vi.fn(),
  restoreTask: vi.fn(),
  sendTask: vi.fn(),
  trashTask: vi.fn(),
}));
vi.mock('@/lib/comments', () => ({ addComment: vi.fn(() => 'posted'), deleteComment: vi.fn() }));
vi.mock('@/lib/attachFiles', async (original) => ({
  ...(await original<typeof import('@/lib/attachFiles')>()),
  addFiles: fake.addFiles,
}));
vi.mock('@/lib/commentReads', () => ({ useMarkCommentsRead: vi.fn() }));
vi.mock('@/lib/compatibility', async (original) => ({
  ...(await original<typeof import('@/lib/compatibility')>()),
  useAttachmentsSupport: () => true,
  useCommentRepliesSupport: () => true,
  useCommentReactionsSupport: () => false,
}));
vi.mock('@/lib/mentionables', () => ({
  useMentionNames: () => new Map(),
  useMentionables: () => [],
  useAgentLooksKey: () => '',
  useAgent: () => null,
}));
vi.mock('@/lib/attachments', () => ({
  addAttachment: vi.fn(),
  removeAttachmentWithUndo: vi.fn(),
  renameAttachment: vi.fn(),
  retryAttachment: vi.fn(),
  useAttachmentSource: () => ({ url: null, state: 'unavailable', retry: vi.fn() }),
  useTaskAttachments: () => ({ attachments: [], isLoading: false }),
}));
vi.mock('@/lib/notificationsState', () => ({ useAutoClearNotification: vi.fn() }));
vi.mock('@/lib/githubLinks', async (original) => ({
  ...(await original<typeof import('@/lib/githubLinks')>()),
  useGithubRepositories: () => [],
}));
vi.mock('@/components/Board/state', () => ({
  board: { use: () => ({ taskTrail: [], openTaskId: 'task-1' }) },
  canOpenTask: () => true,
  current: () => ({ project: { id: 'project-1', statuses: [] }, tasks: [], hiddenTasks: [] }),
  leaveTask: vi.fn(),
  openNewSubtask: vi.fn(),
  openSubtask: vi.fn(),
  update: vi.fn(),
}));
vi.mock('@/components/Board/TaskView', () => ({ cardSurface: '', TaskTitle: () => null }));
vi.mock('@/components/TaskRelations/TaskRelations', () => ({
  TaskRelations: () => null,
  useRelationGroups: () => ({ groups: [], isLoading: false }),
}));
vi.mock('./TaskDescription', () => ({ TaskDescription: () => null }));
vi.mock('./TaskDrawer', () => ({ TaskDrawer: () => null }));
vi.mock('@/components/DescriptionEditor/LazyDescriptionEditor', () => ({
  // Reads its content as it mounts and tells of each change, as the real one does.
  LazyDescriptionEditor: ({
    editable,
    initialContent,
    onChange,
  }: {
    editable?: boolean;
    initialContent: { content: { text: string }[] }[] | null;
    onChange?: (document: unknown) => void;
  }) =>
    editable ? (
      <input
        data-testid="editor"
        defaultValue={initialContent?.[0]?.content[0]?.text ?? ''}
        onChange={(event) => onChange?.(written(event.currentTarget.value))}
      />
    ) : null,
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
const task: Task = {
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
const answered: Comment = {
  id: '018f0000-0000-7000-8000-000000000001',
  workspaceId: 'workspace-1',
  projectId: 'project-1',
  taskId: 'task-1',
  userId: 'someone',
  viaTokenName: null,
  body: written('Which one?') as never,
  createdAt: '2026-10-15T00:00:00Z',
  editedAt: null,
};

/** Wide enough for the workspace, whose timeline has a pane of its own; and too narrow for it. */
const WIDE = 1600;
const NARROW = 440;
const at = (width: number) => (
  <TaskPaneWidthContext value={width}>
    <TaskDetails task={task} project={project} statuses={statuses} tasks={[task]} />
  </TaskPaneWidthContext>
);
const copies = () => document.querySelectorAll('[data-task-timeline]').length;
const inPane = () => document.querySelector<HTMLElement>('[data-task-timeline="pane"]');
const inCard = () => document.querySelector<HTMLElement>('[data-task-timeline=""]');
const editor = (copy: HTMLElement | null) => within(copy!).getByTestId<HTMLInputElement>('editor');
const type = (copy: HTMLElement | null, text: string) =>
  fireEvent.change(editor(copy), { target: { value: text } });
const banner = (copy: HTMLElement | null) => copy?.querySelector('[data-reply-banner]') ?? null;
const press = (copy: HTMLElement | null, name: RegExp | string) =>
  fireEvent.click(within(copy!).getByRole('button', { name }));
/** The comment the task's reply answers. A banner let go still shows while it folds. */
const answers = () => renderHook(() => useCommentReply('task-1')).result.current;
/** One copy takes over from the other on a spring, and the other then goes. */
const settled = () => waitFor(() => expect(copies()).toBe(1), { timeout: 3000 });

beforeEach(() => {
  localStorage.clear();
  clearStagedFiles('task-1');
  synced.timeline = [{ type: 'comment', id: answered.id, comment: answered, pending: false }];
});
afterEach(cleanup);

it.each([
  ['widens', NARROW, WIDE],
  ['narrows', WIDE, NARROW],
])('keeps the comment answered as the task %s, before anything is typed', async (_, from, to) => {
  const shown = (width: number) => (width === WIDE ? inPane() : inCard());
  const { rerender } = render(at(from));
  press(shown(from), 'Reply');
  expect(banner(shown(from))).toBeInTheDocument();

  rerender(at(to));
  expect(copies()).toBe(2);
  await settled();
  expect(answers()).toBe(answered.id);
  expect(banner(shown(to))).toBeInTheDocument();
});

it('keeps it for a reply begun while the task is still widening', async () => {
  const { rerender } = render(at(NARROW));
  rerender(at(WIDE));
  await within(inPane()!).findByRole('button', { name: 'Reply' }, { interval: 5 });
  press(inPane(), 'Reply');
  // The card's copy has yet to go.
  expect(copies()).toBe(2);
  await settled();
  expect(answers()).toBe(answered.id);
  expect(banner(inPane())).toBeInTheDocument();
});

it.each(['Cancel', 'closing the task'])('lets it go with an empty reply: %s', async (how) => {
  const { unmount } = render(at(NARROW));
  press(inCard(), 'Reply');
  if (how === 'Cancel') press(inCard(), 'Cancel');
  unmount();
  render(at(NARROW));
  press(inCard(), /Write a comment/);
  expect(screen.getByTestId('editor')).toBeInTheDocument();
  expect(banner(inCard())).toBeNull();
});

it('lets it go when the page was closed on an empty reply', () => {
  storeCommentReply('task-1', answered.id);
  render(at(NARROW));
  press(inCard(), /Write a comment/);
  expect(banner(inCard())).toBeNull();
});

it.each(['text', 'a file'])('keeps it with a draft of %s while the task is closed', (what) => {
  const { unmount } = render(at(NARROW));
  press(inCard(), 'Reply');
  act(() => {
    if (what === 'text') storeCommentDraft('task-1', written('This one') as never);
    else stageFiles('task-1', [new File(['x'], 'notes.txt')]);
  });
  unmount();
  render(at(NARROW));
  press(inCard(), 'Resume comment draft');
  expect(banner(inCard())).toBeInTheDocument();
});

it('keeps it with a file that is still being checked as the task closes', async () => {
  const { unmount } = render(at(NARROW));
  press(inCard(), 'Reply');
  let accept = (_files: File[]) => {};
  const check = new Promise<File[]>((resolve) => {
    accept = resolve;
  });
  let staged = Promise.resolve();
  act(() => {
    staged = stageChecked('task-1', check);
  });
  unmount();
  accept([new File(['x'], 'notes.txt')]);
  await staged;
  render(at(NARROW));
  press(inCard(), 'Resume comment draft');
  expect(banner(inCard())).toBeInTheDocument();
});

it('gives it back with files that the device could not keep', async () => {
  const file = new File(['x'], 'notes.txt');
  fake.addFiles.mockResolvedValue({ ids: [], failed: [file] });
  render(at(NARROW));
  press(inCard(), 'Reply');
  act(() => stageFiles('task-1', [file]));
  press(inCard(), 'Send');
  fireEvent.click(await within(inCard()!).findByRole('button', { name: 'Resume comment draft' }));
  expect(answers()).toBe(answered.id);
});

it('shows all that was typed when the task narrows again while it is still widening', async () => {
  const { rerender } = render(at(NARROW));
  press(inCard(), /Write a comment/);
  type(inCard(), 'First');
  const copy = inCard();
  rerender(at(WIDE));
  type(inPane(), 'First and more');
  rerender(at(NARROW));
  // The card's copy never went.
  expect(inCard()).toBe(copy);
  expect(editor(inCard()).value).toBe('First and more');
});

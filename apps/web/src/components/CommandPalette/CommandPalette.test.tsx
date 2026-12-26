import { act, fireEvent, render, screen } from '@testing-library/react';
import type { Project, Status } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { waitingFiles } from '@/lib/incomingShares';
import { isUpdateReloadBlocked } from '@/lib/useUpdateReloadBlocked';
import { CommandPalette } from './CommandPalette';

const project: Project = {
  id: 'project',
  workspaceId: 'workspace',
  name: 'Catch',
  key: 'CAT',
  color: 'teal',
  icon: null,
  position: 'a0',
  deletedAt: null,
  priorityNames: ['', '', '', '', ''],
};
const status: Status = {
  id: 'status',
  workspaceId: 'workspace',
  projectId: 'project',
  name: 'Ideas',
  category: 'backlog',
  isDefault: true,
  position: 'a0',
};
const doneStatus: Status = { ...status, id: 'done', name: 'Shipped', category: 'done' };
const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  saveShare: vi.fn(),
  checkSharedFiles: vi.fn(),
  leaveOut: vi.fn(),
  takesFiles: true,
  shell: vi.fn(),
  tasks: { tasks: [] as unknown[], isLoading: false },
}));
vi.mock('@/components/AppShell/shell', () => ({ useShell: () => mocks.shell() }));
vi.mock('@/lib/collections', () => ({
  signedInUserId: null,
  useTasks: () => mocks.tasks,
  useAllTags: () => ({ tags: [], isLoading: false }),
  useAllTaskTags: () => ({ taskTags: [], isLoading: false }),
  useStatuses: () => ({ statuses: [status, doneStatus], isLoading: false }),
}));
vi.mock('@/lib/tasks', () => ({ createTask: (...args: unknown[]) => mocks.create(...args) }));
vi.mock('@/lib/incomingShares', async () => ({
  saveShare: mocks.saveShare,
  checkSharedFiles: mocks.checkSharedFiles,
  leaveOutSharedFile: mocks.leaveOut,
  waitingFiles: (await import('@/lib/store')).createStore({}),
}));
vi.mock('@/lib/compatibility', () => ({ useAttachmentsRefused: () => !mocks.takesFiles }));
vi.mock('motion/react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('motion/react')>()),
  useReducedMotion: () => true,
}));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
vi.mock('@/lib/backButton', () => ({ useBackHandler: () => {} }));
beforeEach(() => {
  mocks.tasks = { tasks: [], isLoading: false };
  mocks.create.mockReset().mockReturnValue('new-task');
  mocks.shell.mockReturnValue({
    project,
    projects: [project],
    workspace: { id: 'workspace', name: 'Personal' },
  });
});

it('does not capture an IME confirmation, and creates only a nonblank title', () => {
  const onOpenTask = vi.fn();
  render(
    <TooltipProvider>
      <CommandPalette mode="capture" onClose={() => {}} onOpenTask={onOpenTask} />
    </TooltipProvider>,
  );
  const input = screen.getByRole('textbox', { name: 'Task title' });
  fireEvent.change(input, { target: { value: '   ' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(mocks.create).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '  日本語  ' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(mocks.create).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter', repeat: true });
  expect(mocks.create).toHaveBeenCalledTimes(1);
  expect(mocks.create).toHaveBeenCalledWith('project', { title: '日本語' });
  expect(onOpenTask).toHaveBeenCalledWith('project', 'new-task', true);
});
it('keeps the title and the palette open if capture fails locally', () => {
  mocks.create.mockImplementation(() => {
    throw new Error('The project has no backlog status');
  });
  const onClose = vi.fn();
  render(
    <TooltipProvider>
      <CommandPalette mode="capture" onClose={onClose} onOpenTask={() => {}} />
    </TooltipProvider>,
  );
  const input = screen.getByRole('textbox', { name: 'Task title' });
  fireEvent.change(input, { target: { value: 'Keep this title' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.getByRole('alert')).toHaveTextContent('The project has no backlog status');
  expect(input).toHaveValue('Keep this title');
  expect(onClose).not.toHaveBeenCalled();
});
it('captures a share into the project last opened, or another, with its description', () => {
  const other: Project = { ...project, id: 'other', name: 'Throw', key: 'THR' };
  mocks.saveShare.mockReset().mockReturnValue('share');
  mocks.shell.mockReturnValue({
    projects: [other, project],
    workspace: { id: 'workspace', name: 'Personal' },
    remembered: { workspaceId: 'workspace', projects: { workspace: 'project' } },
  });
  const onOpenTask = vi.fn();
  const share = { id: 'share', title: 'Example', notes: 'https://example.com' };
  const { unmount } = render(
    <TooltipProvider>
      <CommandPalette mode="capture" share={share} onClose={() => {}} onOpenTask={onOpenTask} />
    </TooltipProvider>,
  );
  expect(isUpdateReloadBlocked()).toBe(true);
  const title = screen.getByRole('textbox', { name: 'Task title' });
  const description = screen.getByRole('textbox', { name: 'Description' });
  expect(title).toHaveValue('Example');
  expect(description).toHaveValue('https://example.com');
  const chooser = screen.getByRole('button', { name: 'Choose capture project' });
  expect(chooser).toHaveTextContent('Catch');
  expect(mocks.saveShare).not.toHaveBeenCalled();
  fireEvent.change(description, { target: { value: 'Read\nhttps://example.com' } });
  // A line break in the description does not save.
  fireEvent.keyDown(description, { key: 'Enter' });
  expect(mocks.saveShare).not.toHaveBeenCalled();
  fireEvent.keyDown(title, { key: 'Enter' });
  expect(mocks.saveShare).toHaveBeenCalledExactlyOnceWith(
    'share',
    'project',
    'Read\nhttps://example.com',
    { title: 'Example' },
  );
  expect(mocks.create).not.toHaveBeenCalled();
  expect(onOpenTask).toHaveBeenCalledWith('project', 'share', true);
  unmount();
  expect(isUpdateReloadBlocked()).toBe(false);
});
it('does not open a share in what is left of the window before it', () => {
  mocks.saveShare.mockReset().mockImplementation((id) => id);
  const window = (id?: string) => (
    <TooltipProvider>
      <CommandPalette
        mode="capture"
        share={id ? { id, title: id, notes: `About ${id}` } : undefined}
        onClose={() => {}}
        onOpenTask={() => {}}
      />
    </TooltipProvider>
  );
  const title = () => {
    const fields = screen.getAllByRole('textbox', { name: 'Task title' });
    return fields.filter((field) => !field.hasAttribute('disabled'));
  };
  const { rerender } = render(window());
  fireEvent.change(title()[0] as HTMLElement, { target: { value: 'Buy milk' } });
  for (const id of ['first', 'second']) {
    rerender(window(id));
    expect(title()).toHaveLength(1);
    expect(title()[0]).toHaveValue(id);
    // Saving the one before must not keep this one from being saved.
    fireEvent.keyDown(title()[0] as HTMLElement, { key: 'Enter' });
    expect(mocks.saveShare).toHaveBeenLastCalledWith(id, 'project', `About ${id}`, { title: id });
  }
});
it('lets a share leave the open board’s project', () => {
  mocks.shell.mockReturnValue({
    project,
    projects: [project],
    workspace: { id: 'workspace', name: 'Personal' },
    remembered: { workspaceId: 'workspace', projects: {} },
  });
  render(
    <TooltipProvider>
      <CommandPalette
        mode="capture"
        share={{ id: 'share', title: 'Example', notes: '' }}
        onClose={() => {}}
        onOpenTask={() => {}}
      />
    </TooltipProvider>,
  );
  expect(screen.getByRole('button', { name: 'Choose capture project' })).toHaveTextContent('Catch');
});
it('requires a destination from the workspace board and rejects an oversized title', () => {
  mocks.shell.mockReturnValue({
    projects: [project],
    workspace: { id: 'workspace', name: 'Personal' },
  });
  render(
    <TooltipProvider>
      <CommandPalette mode="capture" onClose={() => {}} onOpenTask={() => {}} />
    </TooltipProvider>,
  );
  const input = screen.getByRole('textbox', { name: 'Task title' });
  fireEvent.change(input, { target: { value: 'Needs a project' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(mocks.create).not.toHaveBeenCalled();
  // Enter without a project opens the project list instead.
  fireEvent.click(screen.getByRole('option', { name: 'Catch' }));
  fireEvent.change(input, { target: { value: 'x'.repeat(501) } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(screen.getByRole('alert')).toHaveTextContent('500 characters');
  expect(mocks.create).not.toHaveBeenCalled();
});
it('hands a title search cannot place to the capture window', () => {
  mocks.shell.mockReturnValue({
    projects: [project],
    workspace: { id: 'workspace', name: 'Personal' },
  });
  const onModeChange = vi.fn();
  render(
    <TooltipProvider>
      <CommandPalette
        mode="search"
        onClose={() => {}}
        onOpenTask={() => {}}
        onModeChange={onModeChange}
      />
    </TooltipProvider>,
  );
  const input = screen.getByRole('combobox', { name: 'Search tasks and projects' });
  fireEvent.change(input, { target: { value: 'Somewhere new' } });
  expect(screen.getByRole('option', { name: /^Create “Somewhere new”/ })).toHaveTextContent(
    'Choose a project',
  );
  fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
  expect(onModeChange).toHaveBeenCalledWith('capture', 'Somewhere new');
  expect(mocks.create).not.toHaveBeenCalled();
});
it('holds an Enter pressed while tasks load, then opens the task it finds', () => {
  mocks.shell.mockReturnValue({
    projects: [project],
    workspace: { id: 'workspace', name: 'Personal' },
  });
  mocks.tasks = { tasks: [], isLoading: true };
  const onOpenTask = vi.fn();
  const onModeChange = vi.fn();
  // A new element each time, so React renders it again rather than reusing the last result.
  const palette = () => (
    <TooltipProvider>
      <CommandPalette
        mode="search"
        onClose={() => {}}
        onOpenTask={onOpenTask}
        onModeChange={onModeChange}
      />
    </TooltipProvider>
  );
  const { rerender } = render(palette());
  const input = screen.getByRole('combobox', { name: 'Search tasks and projects' });
  fireEvent.change(input, { target: { value: 'water' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onModeChange).not.toHaveBeenCalled();
  expect(onOpenTask).not.toHaveBeenCalled();
  mocks.tasks = {
    isLoading: false,
    tasks: [
      {
        id: 'water',
        workspaceId: 'workspace',
        projectId: 'project',
        number: 4,
        title: 'Water tomatoes',
        description: null,
        descriptionVersion: null,
        parentId: null,
        deletedAt: null,
        closedAt: null,
        createdAt: '2026-10-15T00:00:00Z',
        statusId: 'status',
        priority: 3,
        size: null,
        position: 'a0',
        primaryTagId: null,
      },
    ],
  };
  rerender(palette());
  expect(onOpenTask).toHaveBeenCalledWith('project', 'water', false);
  expect(onModeChange).not.toHaveBeenCalled();
});
it('keeps closed tasks behind a toggle the arrows reach, unless named by identifier', () => {
  const task = (id: string, number: number, title: string, statusId: string) => ({
    id,
    workspaceId: 'workspace',
    projectId: 'project',
    number,
    title,
    description: null,
    descriptionVersion: null,
    parentId: null,
    deletedAt: null,
    closedAt: statusId === 'done' ? '2026-10-16T00:00:00Z' : null,
    createdAt: '2026-10-15T00:00:00Z',
    statusId,
    priority: 3,
    size: null,
    position: 'a0',
    primaryTagId: null,
  });
  mocks.tasks = {
    isLoading: false,
    tasks: [task('tomatoes', 4, 'Water tomatoes', 'status'), task('lawn', 5, 'Water lawn', 'done')],
  };
  const onOpenTask = vi.fn();
  render(
    <TooltipProvider>
      <CommandPalette mode="search" onClose={() => {}} onOpenTask={onOpenTask} />
    </TooltipProvider>,
  );
  const input = screen.getByRole('combobox', { name: 'Search tasks' });
  const option = (name: RegExp) => screen.queryByRole('option', { name });

  // Its identifier finds a closed task straight away.
  fireEvent.change(input, { target: { value: 'cat-5' } });
  expect(option(/^Water\s*lawn/)).toBeInTheDocument();
  expect(option(/closed tasks/)).not.toBeInTheDocument();

  fireEvent.change(input, { target: { value: 'water' } });
  expect(option(/^Water\s*tomatoes/)).toBeInTheDocument();
  expect(option(/^Water\s*lawn/)).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('1 open task');
  const toggle = screen.getByRole('option', { name: /^Show closed tasks/ });
  expect(toggle).toHaveTextContent('1');

  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(toggle).toHaveAttribute('aria-selected', 'true');
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onOpenTask).not.toHaveBeenCalled();
  expect(screen.getByRole('option', { name: /^Hide closed tasks/ })).toBeInTheDocument();
  expect(option(/^Water\s*lawn/)).toBeInTheDocument();

  // Showing them lasts through new words.
  fireEvent.change(input, { target: { value: 'lawn' } });
  expect(screen.getByRole('status')).toHaveTextContent('No open tasks');
  expect(option(/^Water\s*lawn/)).toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onOpenTask).toHaveBeenCalledWith('project', 'lawn', false);
});

describe('the files of a share', () => {
  const share = { id: 'share', title: '', notes: '' };
  const here = { id: 'one', file: new File(['x'], 'Report.pdf', { type: 'application/pdf' }) };
  const coming = { id: 'two', file: { name: 'b.mp4', type: 'video/mp4', size: null } };
  const open = () =>
    render(
      <TooltipProvider>
        <CommandPalette mode="capture" share={share} onClose={() => {}} onOpenTask={() => {}} />
      </TooltipProvider>,
    );
  const title = () => screen.getByRole('textbox', { name: 'Task title' });
  beforeEach(() => {
    mocks.takesFiles = true;
    mocks.saveShare.mockReset().mockReturnValue('share');
    mocks.checkSharedFiles.mockReset();
    mocks.leaveOut.mockReset();
  });
  afterEach(() => waitingFiles.set({}));

  it('are waited for, name the task, and can be left out', () => {
    waitingFiles.set({ share: [here, coming] });
    open();
    expect(screen.getByRole('list', { name: 'Files to attach' }).children).toHaveLength(2);
    expect(screen.getByText('Getting it…')).toBeInTheDocument();
    expect(title()).toHaveAttribute('placeholder', '2 files');
    fireEvent.keyDown(title(), { key: 'Enter' });
    expect(mocks.saveShare).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Leave out b.mp4' }));
    expect(mocks.leaveOut).toHaveBeenCalledExactlyOnceWith('share', 'two');

    act(() => waitingFiles.set({ share: [here] }));
    expect(mocks.checkSharedFiles).toHaveBeenCalledTimes(2);
    expect(mocks.checkSharedFiles).toHaveBeenCalledWith('share', 'workspace');
    fireEvent.keyDown(title(), { key: 'Enter' });
    expect(mocks.saveShare).toHaveBeenCalledExactlyOnceWith('share', 'project', '', {
      title: 'Report',
    });
  });

  it('do not keep a server without attachments from taking the text', () => {
    mocks.takesFiles = false;
    waitingFiles.set({ share: [here, coming] });
    open();
    expect(screen.queryByRole('list', { name: 'Files to attach' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('This server doesn’t take files.');
    expect(mocks.checkSharedFiles).not.toHaveBeenCalled();
    fireEvent.change(title(), { target: { value: 'Only words' } });
    fireEvent.keyDown(title(), { key: 'Enter' });
    expect(mocks.saveShare).toHaveBeenCalledOnce();
  });
});

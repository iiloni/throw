import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { addedFile } from '@/lib/attachFiles';
import type { TaskAttachment } from '@/lib/attachments';
import { FileList, TaskFiles } from './TaskFiles';

const fake = vi.hoisted(() => ({
  remove: vi.fn(),
  retry: vi.fn(async () => {}),
  open: vi.fn(),
  save: vi.fn(),
  rename: vi.fn(),
  source: { url: null as string | null, state: 'unavailable', retry: vi.fn() },
}));
vi.mock('@/lib/attachments', () => ({
  addAttachment: vi.fn(),
  removeAttachmentWithUndo: fake.remove,
  retryAttachment: fake.retry,
  useAttachmentSource: () => fake.source,
}));
vi.mock('@/lib/attachmentLimits', () => ({ attachmentLimits: vi.fn(), checkFiles: vi.fn() }));
vi.mock('./openAttachment', () => ({
  canRead: (file: TaskAttachment) => file.status === 'ready' || file.upload !== null,
  openAttachment: fake.open,
  saveAttachment: fake.save,
}));
vi.mock('./RenameFile', () => ({ openRenameFile: fake.rename }));

let count = 0;
const file = (changes: Partial<TaskAttachment> = {}): TaskAttachment => {
  const id = `file-${++count}`;
  return {
    id,
    workspaceId: 'w',
    projectId: 'p',
    taskId: 't',
    commentId: null,
    userId: 'me',
    name: `${id}.png`,
    mimeType: 'image/png',
    kind: 'image',
    size: 2048,
    status: 'ready',
    width: 1,
    height: 1,
    durationMs: null,
    frameRate: null,
    hasPreview: true,
    createdAt: null,
    upload: null,
    ...changes,
  } as TaskAttachment;
};
const pdf = (changes: Partial<TaskAttachment> = {}) =>
  file({ kind: 'file', mimeType: 'application/pdf', name: 'plan.pdf', ...changes });

beforeEach(() => {
  count = 0;
  vi.clearAllMocks();
  fake.source = { url: null, state: 'unavailable', retry: vi.fn() };
  addedFile.set(null);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});

it('opens a picture with the files beside it, and saves a plain file', () => {
  const files = [file({ name: 'sketch.png' }), pdf()];
  render(<TaskFiles files={files} />);
  expect(screen.getByRole('heading', { name: 'Files · 2' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open sketch.png, image' }));
  expect(fake.open).toHaveBeenCalledWith(files[0], files);
  fireEvent.click(screen.getByRole('button', { name: 'Save plan.pdf' }));
  expect(fake.open).toHaveBeenCalledWith(files[1], files);
  // The server takes no files.
  expect(screen.queryByRole('button', { name: 'Add files' })).toBeNull();
});

it('draws the picture, asks again when a link fails, and then shows its name', () => {
  fake.source = { url: 'https://throw.test/a', state: 'ready', retry: vi.fn() };
  const { container } = render(<TaskFiles files={[file({ name: 'a.png' })]} />);
  fireEvent.error(container.querySelector('img')!);
  expect(fake.source.retry).toHaveBeenCalledTimes(1);
  fireEvent.error(container.querySelector('img')!);
  expect(container.querySelector('img')).toBeNull();
  expect(screen.getByText('a.png')).toBeInTheDocument();
});

it('folds a long list, and opens it for a file just added', () => {
  const files = Array.from({ length: 30 }, () => file());
  render(<TaskFiles files={files} />);
  expect(screen.getAllByRole('listitem')).toHaveLength(6);
  fireEvent.click(screen.getByRole('button', { name: 'Show all 30 files' }));
  expect(screen.getAllByRole('listitem')).toHaveLength(30);
  fireEvent.click(screen.getByRole('button', { name: 'Show fewer' }));
  const reveal = vi.fn();
  Element.prototype.scrollIntoView = reveal;
  act(() => addedFile.set('file-30'));
  expect(screen.getByRole('button', { name: 'Show fewer' })).toBeInTheDocument();
  expect(reveal).toHaveBeenCalledTimes(1);
  expect(addedFile.get()).toBeNull();
});

it('leaves a file just added to the copy of the list that can be reached', () => {
  const added = file();
  Element.prototype.scrollIntoView = vi.fn();
  render(
    <div inert>
      <TaskFiles files={[added]} />
    </div>,
  );
  act(() => addedFile.set(added.id));
  expect(addedFile.get()).toBe(added.id);
});

it('says why one failed, first, and tries it again', () => {
  const failed = file({
    name: 'huge.png',
    status: 'pending',
    upload: { state: 'failed', code: 'TOO_LARGE', message: 'It is too large.' },
  } as Partial<TaskAttachment>);
  render(
    <FileList
      files={[...Array.from({ length: 5 }, () => pdf()), failed]}
      canChange
      label="Files"
    />,
  );
  const [first] = screen.getAllByRole('listitem');
  expect(first).toHaveTextContent('It is too large.');
  // Nothing on it says that it is still on its way.
  expect(first!.querySelector('.lucide-cloud-upload')).toBeNull();
  fireEvent.click(within(first!).getByRole('button', { name: 'Try again' }));
  expect(fake.retry).toHaveBeenCalledWith(failed.id);
});

it('reports progress, and says once why files wait', () => {
  const uploading = file({ status: 'pending', upload: { state: 'uploading', progress: 0.4 } });
  const waiting = file({ status: 'pending', upload: { state: 'waiting', reason: 'offline' } });
  render(<TaskFiles files={[uploading, waiting]} />);
  expect(screen.getByRole('progressbar', { name: 'Uploading file-1.png' })).toHaveAttribute(
    'aria-valuenow',
    '40',
  );
  expect(screen.getByRole('status')).toHaveTextContent('1 file is kept here.');
});

async function openMenu(name: string) {
  const trigger = screen.getByRole('button', { name: `Manage ${name}` });
  fireEvent.keyDown(trigger, { key: 'Enter' });
  await screen.findByRole('menu');
}
const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim());

it('removes with a menu, and moves focus to the next file', async () => {
  const files = [file(), file()];
  render(<TaskFiles files={files} />);
  await openMenu('file-1.png');
  expect(items()).toEqual(['Open', 'Save to device', 'Rename', 'Remove']);
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
  expect(fake.remove).toHaveBeenCalledWith(files[0]);
  expect(screen.getByRole('button', { name: 'Open file-2.png, image' })).toHaveFocus();
});

it('lets someone else’s comment files only be read', async () => {
  render(<FileList files={[file()]} canChange={false} label="Attached files" />);
  await openMenu('file-1.png');
  expect(items()).toEqual(['Open', 'Save to device']);
});

it('offers nothing for a file that is still on another device', () => {
  render(<FileList files={[file({ status: 'pending' })]} canChange={false} label="Files" />);
  expect(screen.queryByRole('button', { name: /Manage/ })).toBeNull();
  const tile = screen.getByRole('button', { name: /Not sent from another device yet/ });
  expect(tile).toHaveAttribute('aria-disabled', 'true');
  fireEvent.click(tile);
  expect(fake.open).not.toHaveBeenCalled();
});

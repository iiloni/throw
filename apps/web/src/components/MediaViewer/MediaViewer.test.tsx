import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { TaskAttachment } from '@/lib/attachments';
import { MediaViewer } from './MediaViewer';
import { viewableFiles } from './viewer';

const fake = vi.hoisted(() => ({
  save: vi.fn(),
  toast: vi.fn(),
  sources: {} as Record<string, { url: string | null; state: string; retry: () => void }>,
}));
vi.mock('sonner', () => ({ toast: fake.toast }));
vi.mock('@/lib/attachments', () => ({
  useTaskAttachments: vi.fn(),
  useAttachmentSource: ({ id }: { id: string }, variant: string) =>
    fake.sources[`${id}:${variant}`] ?? { url: null, state: 'loading', retry: () => {} },
}));
vi.mock('../TaskFiles/openAttachment', () => ({
  canSave: () => true,
  saveAttachment: fake.save,
}));

const file = (id: string, changes: Partial<TaskAttachment> = {}) =>
  ({
    id,
    taskId: 't',
    commentId: null,
    name: `${id}.png`,
    mimeType: 'image/png',
    kind: 'image',
    size: 2048,
    status: 'ready',
    width: 1000,
    height: 1000,
    durationMs: null,
    hasPreview: true,
    upload: null,
    ...changes,
  }) as TaskAttachment;
const source = (url: string | null, state = url ? 'ready' : 'unavailable') => ({
  url,
  state,
  retry: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.sources = {};
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(700);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', (query: string) => ({
    // A desktop, and without motion, so that everything is in its place at once.
    matches: true,
    media: query,
    addEventListener() {},
    removeEventListener() {},
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const current = () => document.querySelector('[data-slide]:not([inert])')!;

it('pages over what can be seen, pictures first, and leaves out the rest', () => {
  vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) =>
    type === 'video/quicktime' ? '' : 'maybe',
  );
  const files = [
    file('song', { kind: 'audio', mimeType: 'audio/mpeg' }),
    file('photo'),
    file('pdf', { kind: 'file', mimeType: 'application/pdf' }),
    file('heic', { mimeType: 'image/heic' }),
    file('mov', { kind: 'video', mimeType: 'video/quicktime' }),
    file('elsewhere', { status: 'pending' }),
    file('sending', { status: 'pending', upload: { state: 'uploading', progress: 0.5 } }),
  ];
  expect(viewableFiles(files).map(({ id }) => id)).toEqual(['photo', 'sending', 'song']);
});

it('shows the preview until the original is drawn', async () => {
  fake.sources = { 'a:preview': source('blob:small'), 'a:original': source('https://t/a') };
  render(<MediaViewer opened={file('a')} files={[file('a')]} onClose={vi.fn()} />);
  expect(screen.getByRole('dialog', { name: 'a.png' })).toBeInTheDocument();
  const [small, large] = [...current().querySelectorAll('img')];
  expect(small).toHaveAttribute('src', 'blob:small');
  expect(current()).toHaveTextContent('Loading full size');
  fireEvent.load(large!);
  await waitFor(() => expect(current().querySelectorAll('img')).toHaveLength(1));
  expect(screen.getByRole('img', { name: 'a.png' })).toHaveAttribute('src', 'https://t/a');
  expect(current()).not.toHaveTextContent('Loading');
});

it('asks once for a new link, and then says that a photo cannot be shown', () => {
  const original = source('https://t/a');
  fake.sources = { 'a:original': original };
  render(<MediaViewer opened={file('a')} files={[file('a')]} onClose={vi.fn()} />);
  fireEvent.error(screen.getByRole('img', { name: 'a.png' }));
  expect(original.retry).toHaveBeenCalledTimes(1);
  fireEvent.error(screen.getByRole('img', { name: 'a.png' }));
  expect(original.retry).toHaveBeenCalledTimes(1);
  expect(current()).toHaveTextContent('This image could not be shown here.');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(original.retry).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('img', { name: 'a.png' })).toBeInTheDocument();
});

it('says when only the preview is on the device, or nothing is', () => {
  fake.sources = { 'a:preview': source('blob:small'), 'a:original': source(null) };
  const files = [file('a'), file('b')];
  fake.sources['b:preview'] = source(null);
  fake.sources['b:original'] = source(null);
  render(<MediaViewer opened={files[0]!} files={files} onClose={vi.fn()} />);
  expect(screen.getByRole('img', { name: 'a.png' })).toHaveAttribute('src', 'blob:small');
  expect(current()).toHaveTextContent('Only a preview is here while offline');
  fireEvent.keyDown(window, { key: 'ArrowRight' });
  expect(current()).toHaveTextContent('is on the server, which does not answer');
});

it('takes the next file’s place for one that was removed, and closes after the last', () => {
  const [a, b] = [file('a'), file('b')];
  const close = vi.fn();
  const view = render(<MediaViewer opened={a} files={[a, b]} onClose={close} />);
  view.rerender(<MediaViewer opened={a} files={[b]} onClose={close} />);
  expect(fake.toast).toHaveBeenCalledWith('“a.png” was removed');
  expect(screen.getByRole('dialog', { name: 'b.png' })).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
  view.rerender(<MediaViewer opened={a} files={[]} onClose={close} />);
  expect(close).toHaveBeenCalledTimes(1);
});

it('goes on where a video was when its link expired', () => {
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  const video = file('v', { kind: 'video', mimeType: 'video/webm', name: 'v.webm' });
  fake.sources = { 'v:original': source('https://t/1') };
  const viewer = (
    <StrictMode>
      <MediaViewer opened={video} files={[video]} onClose={vi.fn()} />
    </StrictMode>
  );
  const view = render(viewer);
  const player = () => document.querySelector('video')!;
  expect(player()).toHaveAttribute('src', 'https://t/1');
  let time = 42;
  Object.defineProperty(player(), 'currentTime', {
    configurable: true,
    get: () => time,
    set: (next) => {
      time = next;
    },
  });
  Object.defineProperty(player(), 'paused', { configurable: true, value: false });
  fireEvent.error(player());
  expect(fake.sources['v:original']!.retry).toHaveBeenCalledTimes(1);
  time = 0;
  fake.sources['v:original'] = source('https://t/2');
  view.rerender(
    <StrictMode>
      <MediaViewer opened={video} files={[video]} onClose={() => {}} />
    </StrictMode>,
  );
  expect(player()).toHaveAttribute('src', 'https://t/2');
  fireEvent.loadedMetadata(player());
  expect(time).toBe(42);
  expect(play).toHaveBeenCalled();
});

it('closes with Escape and its button, and saves', () => {
  const close = vi.fn();
  const a = file('a');
  render(<MediaViewer opened={a} files={[a]} onClose={close} />);
  fireEvent.click(screen.getByRole('button', { name: 'Save to device' }));
  expect(fake.save).toHaveBeenCalledWith(a);
  act(() => void fireEvent.keyDown(document.body, { key: 'Escape' }));
  expect(close).toHaveBeenCalled();
  close.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(close).toHaveBeenCalledTimes(1);
  // Alone, it has nothing to turn to.
  expect(screen.queryByRole('button', { name: 'Next file' })).toBeNull();
});

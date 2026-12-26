import { expect, it, vi } from 'vitest';
import type { UploadStatus } from '@/lib/attachments';
import { formatDuration, isTile, isViewable, splitName, uploadText, waitingText } from './fileText';

const waiting = (reason: 'offline' | 'no-storage' | 'no-space' | 'server' | null) =>
  ({ upload: { state: 'waiting', reason } as UploadStatus }) as const;

it('keeps the end of a long name', () => {
  expect(splitName('notes.txt')).toEqual(['notes.txt', '']);
  const [head, tail] = splitName('Quarterly planning workshop, second day.pdf');
  expect(head + tail).toBe('Quarterly planning workshop, second day.pdf');
  expect(tail).toBe(' day.pdf'.padStart(9, 'd'));
  // A name in emoji is not cut within one.
  expect(splitName('😀'.repeat(20))[1]).toBe('😀'.repeat(9));
});

it('writes lengths as players do', () => {
  expect(formatDuration(6600)).toBe('0:07');
  expect(formatDuration(65_000)).toBe('1:05');
  expect(formatDuration(3_725_000)).toBe('1:02:05');
});

it('shows a picture in the grid, except one that few browsers draw or that failed', () => {
  const file = { kind: 'image', mimeType: 'image/png', upload: null } as const;
  expect(isTile(file)).toBe(true);
  expect(isTile({ ...file, mimeType: 'image/heic' })).toBe(false);
  expect(isTile({ ...file, kind: 'file' })).toBe(false);
  const upload = { state: 'failed', code: 'TOO_LARGE', message: 'No.' } as UploadStatus;
  expect(isTile({ ...file, upload })).toBe(false);
});

it('opens only what the browser shows', () => {
  const play = vi
    .spyOn(HTMLMediaElement.prototype, 'canPlayType')
    .mockImplementation((type) => (type === 'video/mp4' ? 'maybe' : ''));
  expect(isViewable({ kind: 'image', mimeType: 'image/png' })).toBe(true);
  expect(isViewable({ kind: 'image', mimeType: 'image/heic' })).toBe(false);
  expect(isViewable({ kind: 'video', mimeType: 'video/mp4' })).toBe(true);
  expect(isViewable({ kind: 'video', mimeType: 'video/x-flv' })).toBe(false);
  expect(isViewable({ kind: 'file', mimeType: 'application/pdf' })).toBe(false);
  play.mockRestore();
});

it('says how an upload stands', () => {
  expect(uploadText({ status: 'ready', upload: null })).toBeNull();
  expect(uploadText({ status: 'pending', upload: null })).toBe('Not sent from another device yet');
  expect(uploadText({ status: 'pending', upload: { state: 'uploading', progress: 0.426 } })).toBe(
    'Uploading 42%',
  );
  // Every byte is sent, and the server has yet to say so.
  expect(uploadText({ status: 'pending', upload: { state: 'uploading', progress: 1 } })).toBe(
    'Finishing',
  );
});

it('says once why files wait', () => {
  expect(waitingText([{ upload: null }, waiting(null)])).toBeNull();
  expect(waitingText([waiting('offline')])).toBe(
    '1 file is kept here. Throw will upload it when you are back online.',
  );
  expect(waitingText([waiting('no-storage'), waiting('no-storage')])).toContain(
    '2 files are kept here.',
  );
});

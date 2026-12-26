import type { Attachment } from '@throw/shared';
import { expect, it, vi } from 'vitest';
import type { Upload } from './attachmentStore';

vi.mock('./collections', () => ({ signedInUserId: null }));
vi.mock('./api', () => ({ api: {} }));
const { mergeAttachments } = await import('./attachments');

const row = (id: string, changes: Partial<Attachment> = {}): Attachment => ({
  id,
  workspaceId: 'workspace',
  projectId: 'project',
  taskId: 'task',
  commentId: null,
  userId: 'user',
  name: `${id}.png`,
  mimeType: 'image/png',
  kind: 'image',
  size: 3,
  status: 'ready',
  width: 10,
  height: 10,
  durationMs: null,
  frameRate: null,
  hasPreview: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...changes,
});
const upload = (id: string, changes: Partial<Upload> = {}): Upload => ({
  id,
  workspaceId: 'workspace',
  projectId: 'project',
  taskId: 'task',
  commentId: null,
  userId: 'user',
  name: `${id}.png`,
  mimeType: 'image/png',
  size: 3,
  addedAt: 0,
  announced: true,
  parentSeen: true,
  uploaded: false,
  renamed: false,
  removed: false,
  confirmed: false,
  failure: null,
  ...changes,
});
const summary = (...args: Parameters<typeof mergeAttachments>) =>
  mergeAttachments(...args).map(({ id, name, status, upload }) => [
    id,
    name,
    status,
    upload?.state ?? null,
  ]);

it('shows a file from its upload until its row says that it is there', () => {
  const uploading = { a: { state: 'uploading', progress: 0.5 } } as const;
  expect(summary([], [upload('a')], {})).toEqual([['a', 'a.png', 'pending', 'waiting']]);
  // Its row comes as soon as it is announced.
  const pending = row('a', { status: 'pending' });
  expect(summary([pending], [upload('a')], uploading)).toEqual([
    ['a', 'a.png', 'pending', 'uploading'],
  ]);
  const uploaded = upload('a', { uploaded: true });
  expect(summary([pending], [uploaded], uploading)).toEqual([['a', 'a.png', 'ready', null]]);
  const [file] = mergeAttachments([row('a')], [uploaded], uploading);
  expect(file).toEqual({ ...row('a'), upload: null });
});

it('says why one was stopped, whatever its last status was', () => {
  const failure = { code: 'TOO_LARGE', message: 'Up to 100 MB.' };
  const statuses = { a: { state: 'uploading', progress: 1 } } as const;
  expect(mergeAttachments([], [upload('a', { failure })], statuses)[0]?.upload).toEqual({
    state: 'failed',
    ...failure,
  });
  // From a newer build.
  const unknown = upload('a', { failure: { code: 'NEW', message: 'No.' } });
  expect(mergeAttachments([], [unknown], {})[0]?.upload).toMatchObject({ code: 'REFUSED' });
});

it('hides one that is being removed, and names one as it was renamed', () => {
  const renamed = upload('b', { uploaded: true, renamed: true, name: 'new.png' });
  expect(summary([row('a'), row('b')], [upload('a', { removed: true }), renamed], {})).toEqual([
    ['b', 'new.png', 'ready', null],
  ]);
});

it('keeps the order in which files were attached', () => {
  expect(summary([row('c'), row('a')], [upload('b')], {}).map(([id]) => id)).toEqual([
    'a',
    'b',
    'c',
  ]);
});

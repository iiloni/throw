// @vitest-environment node
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { uuidv7 } from 'uuidv7';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  native: false,
  user: { id: 'one' } as { id: string } | null,
  tasks: new Map<string, unknown>(),
  insertTask: vi.fn(),
  stored: vi.fn(async () => {}),
  addFiles: vi.fn(async (..._: unknown[]) => ({ failed: [] as unknown[] })),
  tellRefused: vi.fn(),
  sortFiles: vi.fn(),
  takesFiles: true,
  tasksReady: true,
  /** Settles once the account is not signing out. */
  staying: Promise.resolve(),
  saving: null as Promise<unknown> | null,
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('./auth', () => ({
  getSignedInUser: () => mocks.user,
  expiredUserId: () => null,
  currentPath: () => '/',
}));
vi.mock('./collections', () => ({
  waitForPendingWritesStored: mocks.stored,
  tasksCollection: { isReady: () => mocks.tasksReady },
}));
vi.mock('./attachFiles', () => ({ addFiles: mocks.addFiles, tellRefused: mocks.tellRefused }));
vi.mock('./attachmentLimits', () => ({ sortFiles: mocks.sortFiles }));
vi.mock('./compatibility', () => ({ attachmentsRefused: () => !mocks.takesFiles }));
vi.mock('./signOutMark', () => ({
  isHeld: () => false,
  noteSaving: (saving: Promise<unknown>) => {
    mocks.saving = saving;
    return saving;
  },
  untilSignOutMark: () => mocks.staying,
}));
vi.mock('./startupPhases', () => ({ startupPhases: { whenReady: async () => {} } }));
vi.mock('./tasks', () => ({
  getTask: (id: string) => mocks.tasks.get(id),
  insertTask: mocks.insertTask,
}));

type Inbox = typeof import('./shareInbox');
type Shares = typeof import('./incomingShares');
let inbox: Inbox;
let shares: Shares;
let claims: typeof import('./shareClaims');
let stop: () => void;

/** Loads the page again: the inbox and the tasks stay, and what the page held goes. */
async function load() {
  stop?.();
  vi.resetModules();
  inbox = await import('./shareInbox');
  claims = await import('./shareClaims');
  shares = await import('./incomingShares');
  stop = shares.watchIncomingShares();
}
const waiting = () => shares.waitingShares.get().map(({ id }) => id);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A share that came `age` ms ago. */
async function arrive(userId: string | null, age = 0) {
  const time = (Date.now() - age).toString(16).padStart(12, '0');
  const id = `${time.slice(0, 8)}-${time.slice(8)}${uuidv7().slice(13)}`;
  const share = inbox.newShare(
    { title: 'Example', text: 'https://example.com', url: '' },
    { id, userId },
  );
  if (!share) throw new Error('No share');
  await claims.receiveShare(share);
  return share.id;
}

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  // It reaches the tests in other threads.
  vi.stubGlobal('BroadcastChannel', undefined);
  // Node has locks too, and `load` could not end those of the page before.
  vi.stubGlobal('navigator', {});
  mocks.native = false;
  mocks.user = { id: 'one' };
  mocks.tasks.clear();
  mocks.insertTask.mockReset().mockImplementation((_project, fields: { id: string }) => {
    mocks.tasks.set(fields.id, fields);
    return { id: fields.id, transaction: { state: 'persisting' } };
  });
  mocks.stored.mockReset().mockResolvedValue(undefined);
  mocks.addFiles.mockReset().mockResolvedValue({ failed: [] });
  mocks.tellRefused.mockReset();
  mocks.sortFiles
    .mockReset()
    .mockImplementation(async (_, files) => ({ accepted: files, refused: [] }));
  mocks.takesFiles = true;
  mocks.tasksReady = true;
  mocks.staying = Promise.resolve();
  await load();
});
afterEach(() => {
  stop();
  vi.unstubAllGlobals();
});

it('shows a share as it arrives, and again after a reload', async () => {
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  await load();
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  expect(mocks.insertTask).not.toHaveBeenCalled();
});

it('makes one task, under the share’s id', async () => {
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  expect(shares.saveShare(id, 'project', 'Notes', { title: 'Edited' })).toBe(id);
  expect(mocks.insertTask).toHaveBeenCalledExactlyOnceWith('project', {
    id,
    title: 'Edited',
    description: [{ type: 'paragraph', content: [{ type: 'text', text: 'Notes', styles: {} }] }],
  });
  expect(waiting()).toEqual([]);
  // Closing the window behind it does not cancel it.
  shares.dismissShare(id);
  await vi.waitFor(async () =>
    expect(await inbox.getIncomingShare(id)).toMatchObject({ complete: true, dismissed: false }),
  );
  shares.saveShare(id, 'project', '', {});
  expect(mocks.insertTask).toHaveBeenCalledOnce();
  await load();
  await settle();
  expect(waiting()).toEqual([]);
});

it('does not ask again about a task that was saved before the app was closed', async () => {
  const id = await arrive('one');
  mocks.tasks.set(id, {});
  await load();
  await vi.waitFor(async () =>
    expect(await inbox.getIncomingShare(id)).toMatchObject({ complete: true }),
  );
  expect(waiting()).toEqual([]);
});

it('keeps a share whose task could not be stored', async () => {
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  mocks.insertTask.mockReturnValue({ id, transaction: { state: 'failed' } });
  shares.saveShare(id, 'project', '', { title: 'Example' });
  await settle();
  expect(await inbox.getIncomingShare(id)).toMatchObject({ complete: false, title: 'Example' });
});

it('leaves the window open when the task cannot be made', async () => {
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  mocks.insertTask.mockImplementation(() => {
    throw new Error('Signing out');
  });
  expect(() => shares.saveShare(id, 'project', '', {})).toThrow('Signing out');
  expect(waiting()).toEqual([id]);
});

it('keeps a canceled share canceled', async () => {
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  shares.dismissShare(id);
  expect(waiting()).toEqual([]);
  await vi.waitFor(async () =>
    expect(await inbox.getIncomingShare(id)).toMatchObject({ dismissed: true, text: '' }),
  );
  await load();
  await settle();
  expect(waiting()).toEqual([]);
});

it('never shows another account’s share', async () => {
  const id = await arrive('two');
  await load();
  await settle();
  expect(waiting()).toEqual([]);
  mocks.user = { id: 'two' };
  await load();
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
});

it('takes a share nobody has, but not one whose own page is about to open', async () => {
  const fresh = await arrive(null);
  const left = await arrive(null, 60_000);
  await load();
  await vi.waitFor(() => expect(waiting()).toEqual([left]));
  await settle();
  expect(await inbox.getIncomingShare(fresh)).toMatchObject({ userId: null });
  // The Android app has no other page.
  mocks.native = true;
  await load();
  await vi.waitFor(() => expect(waiting()).toEqual([left, fresh]));
});

it('shows a share in one tab at a time', async () => {
  const locks = new Set<string>();
  vi.stubGlobal('navigator', {
    locks: {
      request: async (name: string, ...rest: unknown[]) => {
        const run = rest.at(-1) as () => Promise<void>;
        if (locks.has(name)) throw new DOMException('Timed out', 'TimeoutError');
        locks.add(name);
        await run();
        locks.delete(name);
      },
    },
  });
  const id = await arrive('one');
  await vi.waitFor(() => expect(waiting()).toEqual([id]));
  const first = shares;
  await load();
  await settle();
  expect(waiting()).toEqual([]);
  first.dismissShare(id);
  await vi.waitFor(() => expect(locks.size).toBe(0));
});

describe('files', () => {
  /** A share of files, whose bytes are here but for those named `late`. */
  async function arriveWithFiles(...names: string[]) {
    // The Android app's: a browser's service worker would be the one still storing them.
    mocks.native = true;
    const files = names.map((name) => ({
      id: uuidv7(),
      name,
      type: 'text/plain',
      size: 5,
      ready: false,
    }));
    const share = inbox.newShare({ title: '', text: '', url: '', files }, { userId: 'one' });
    if (!share) throw new Error('No share');
    await claims.receiveShare(share);
    for (const { id, name } of files)
      if (!name.startsWith('late')) await inbox.storeSharedFile(share.id, id, new Blob(['words']));
    return { id: share.id, fileIds: files.map((file) => file.id) };
  }
  const listed = (id: string) => (shares.waitingFiles.get()[id] ?? []).map(({ file }) => file.name);
  const arrivedFiles = (id: string) =>
    (shares.waitingFiles.get()[id] ?? []).filter(({ file }) => file instanceof File);
  const isOver = (id: string) =>
    vi.waitFor(async () =>
      expect(await inbox.getIncomingShare(id)).toMatchObject({ complete: true, files: [] }),
    );

  it('are listed as they arrive', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt', 'late.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    expect(listed(id)).toEqual(['a.txt', 'late.txt']);
    const [first] = arrivedFiles(id);
    await inbox.storeSharedFile(id, fileIds[1] ?? '', new Blob(['words']));
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    // The same object, or its picture would be drawn again.
    expect(arrivedFiles(id)[0]).toBe(first);
  });

  it('are attached under their own ids once the task is stored', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt', 'b.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    const { promise, resolve } = Promise.withResolvers<void>();
    mocks.stored.mockReturnValue(promise);
    shares.saveShare(id, 'project', '', { title: '2 files' });
    await settle();
    expect(mocks.addFiles).not.toHaveBeenCalled();
    resolve();
    await isOver(id);
    expect(
      mocks.addFiles.mock.calls.map(([task, files, comment, ids]) => [
        task,
        (files as File[]).map(({ name, type }) => [name, type]),
        comment,
        ids,
      ]),
    ).toEqual([
      [id, [['a.txt', 'text/plain']], null, [fileIds[0]]],
      [id, [['b.txt', 'text/plain']], null, [fileIds[1]]],
    ]);
  });

  it('are still attached when the app was closed in between, without those that were', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt', 'b.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    // The app ends while the second is being attached.
    mocks.addFiles.mockResolvedValueOnce({ failed: [] }).mockReturnValueOnce(new Promise(() => {}));
    shares.saveShare(id, 'project', '', { title: '2 files' });
    await vi.waitFor(() => expect(mocks.addFiles).toHaveBeenCalledTimes(2));
    mocks.addFiles.mockClear();
    await load();
    await isOver(id);
    expect(mocks.insertTask).toHaveBeenCalledOnce();
    expect(waiting()).toEqual([]);
    expect(mocks.addFiles).toHaveBeenCalledOnce();
    expect(mocks.addFiles.mock.calls[0]?.[3]).toEqual([fileIds[1]]);
  });

  it('wait while the account is signing out, and are attached if it stays', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    const { promise, resolve } = Promise.withResolvers<void>();
    mocks.staying = promise;
    shares.saveShare(id, 'project', '', { title: 'File' });
    // What a sign-out waits for before it counts them.
    await mocks.saving;
    expect(await inbox.unattachedFileIds('one')).toEqual(fileIds);
    await settle();
    expect(mocks.addFiles).not.toHaveBeenCalled();
    // A sign-out would delete them, so it has to count them.
    expect(await inbox.unattachedFileIds('one')).toEqual(fileIds);
    expect(await inbox.unattachedFileIds('two')).toEqual([]);
    resolve();
    await isOver(id);
    expect(mocks.addFiles).toHaveBeenCalledOnce();
    expect(await inbox.unattachedFileIds('one')).toEqual([]);
  });

  it('wait until the task is stored, however long that takes', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    mocks.stored.mockRejectedValueOnce(new Error('Still being saved'));
    shares.saveShare(id, 'project', '', {});
    await vi.waitFor(() => expect(mocks.addFiles).toHaveBeenCalledOnce(), { timeout: 3000 });
    await isOver(id);
  });

  it('can be left out, and go with a canceled share', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt', 'b.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    shares.leaveOutSharedFile(id, fileIds[0] ?? '');
    expect(listed(id)).toEqual(['b.txt']);
    await vi.waitFor(async () =>
      expect((await inbox.readSharedFiles(fileIds)).has(fileIds[0] ?? '')).toBe(false),
    );
    await settle();
    expect(listed(id)).toEqual(['b.txt']);
    shares.dismissShare(id);
    await isOver(id);
    expect((await inbox.readSharedFiles(fileIds)).size).toBe(0);
    expect(mocks.addFiles).not.toHaveBeenCalled();
  });

  it('that the server would not take are left out, and the person is told once', async () => {
    const { id } = await arriveWithFiles('a.txt', 'big.txt', 'late.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    await inbox.refuseSharedFiles(id, null, 'unreadable');
    mocks.sortFiles.mockImplementation(async (_, files: { name: string }[]) => ({
      accepted: files.filter(({ name }) => name !== 'big.txt'),
      refused: files
        .filter(({ name }) => name === 'big.txt')
        .map(({ name }) => ({ name, reason: 'Too big' })),
    }));
    shares.checkSharedFiles(id, 'workspace');
    shares.checkSharedFiles(id, 'workspace');
    await vi.waitFor(() => expect(listed(id)).toEqual(['a.txt']));
    await settle();
    expect(mocks.tellRefused.mock.calls.flatMap(([refused]) => refused)).toEqual([
      { name: 'late.txt', reason: 'The other app did not send all of it.' },
      { name: 'big.txt', reason: 'Too big' },
    ]);
  });

  it('stay for the next start when the device could not keep them, a few times', async () => {
    const { id, fileIds } = await arriveWithFiles('a.txt', 'b.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(2));
    const refuse = async (_: unknown, files: unknown) => ({
      failed: (files as File[]).filter(({ name }) => name === 'a.txt'),
    });
    mocks.addFiles.mockImplementation(refuse);
    shares.saveShare(id, 'project', '', { title: '2 files' });
    for (let start = 1; start < 3; start++) {
      await vi.waitFor(async () =>
        expect(await inbox.getIncomingShare(id)).toMatchObject({
          failures: start,
          files: [{ id: fileIds[0] }],
        }),
      );
      await load();
    }
    await isOver(id);
    const notes = mocks.addFiles.mock.calls.filter(([, files]) =>
      (files as File[]).some(({ name }) => name === 'a.txt'),
    );
    expect(notes.map(([, , , , note]) => note !== '')).toEqual([true, true, false]);
    expect(mocks.insertTask).toHaveBeenCalledOnce();
  });

  it('are attached to a task that is slow to load, and never offered again', async () => {
    const { id } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    await inbox.markShareSaved(id);
    mocks.tasksReady = false;
    await load();
    await settle();
    expect(waiting()).toEqual([]);
    expect(mocks.addFiles).not.toHaveBeenCalled();
    mocks.tasks.set(id, {});
    await vi.waitFor(() => expect(mocks.addFiles).toHaveBeenCalledOnce(), { timeout: 3000 });
    await isOver(id);
  });

  it('go with a task that was deleted', async () => {
    const { id } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    await inbox.markShareSaved(id);
    await load();
    await isOver(id);
    expect(mocks.addFiles).not.toHaveBeenCalled();
  });

  it('are not lost by closing a window that opened before its task was known', async () => {
    const { id } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    mocks.tasks.set(id, {});
    shares.dismissShare(id);
    await isOver(id);
    expect(mocks.addFiles).toHaveBeenCalledOnce();
  });

  it('are told of when the browser has dropped their bytes', async () => {
    const { id, fileIds } = await arriveWithFiles('late.txt', 'b.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    const [lost = ''] = fileIds;
    const real = IDBObjectStore.prototype.put;
    const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
    ) {
      return value.shareId ? this.get(value.id) : real.call(this, value);
    });
    await inbox.storeSharedFile(id, lost, new Blob(['words']));
    put.mockRestore();
    await vi.waitFor(() => expect(listed(id)).toEqual(['b.txt']));
    expect(mocks.tellRefused).toHaveBeenCalledExactlyOnceWith([
      { name: 'late.txt', reason: 'This device could not keep it.' },
    ]);
  });

  it('do not go to a server that takes none', async () => {
    const { id } = await arriveWithFiles('a.txt');
    await vi.waitFor(() => expect(arrivedFiles(id)).toHaveLength(1));
    mocks.takesFiles = false;
    shares.saveShare(id, 'project', 'Words', { title: 'Words' });
    await isOver(id);
    expect(mocks.insertTask).toHaveBeenCalledOnce();
    expect(mocks.addFiles).not.toHaveBeenCalled();
  });
});

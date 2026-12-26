import { IDBFactory } from 'fake-indexeddb';
import { uuidv7 } from 'uuidv7';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  native: false,
  user: { id: 'one' } as { id: string } | null,
  tasks: new Map<string, unknown>(),
  insertTask: vi.fn(),
  stored: vi.fn(async () => {}),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => mocks.native } }));
vi.mock('./auth', () => ({
  getSignedInUser: () => mocks.user,
  expiredUserId: () => null,
  currentPath: () => '/',
}));
vi.mock('./collections', () => ({ waitForPendingWritesStored: mocks.stored }));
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
  mocks.native = false;
  mocks.user = { id: 'one' };
  mocks.tasks.clear();
  mocks.insertTask.mockReset().mockImplementation((_project, fields: { id: string }) => {
    mocks.tasks.set(fields.id, fields);
    return { id: fields.id, transaction: { state: 'persisting' } };
  });
  mocks.stored.mockReset().mockResolvedValue(undefined);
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
      request: async (name: string, _: unknown, run: () => Promise<void>) => {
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

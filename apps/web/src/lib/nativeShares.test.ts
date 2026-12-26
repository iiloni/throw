// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { uuidv7 } from 'uuidv7';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: vi.fn(() => 'android'),
  getPending: vi.fn(),
  acknowledge: vi.fn(async (_: { id: string }) => {}),
  take: vi.fn(async (_: { id: string }) => {}),
  release: vi.fn(async (_: { id: string; fileId: string }) => {}),
  listen: vi.fn(),
  remove: vi.fn(async () => {}),
}));
const accounts = vi.hoisted(() => ({
  user: null as { id: string } | null,
  expired: null as string | null,
  path: '/',
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: native.platform, convertFileSrc: (path: string) => `app:${path}` },
  registerPlugin: () => ({
    getPending: native.getPending,
    acknowledge: native.acknowledge,
    take: native.take,
    release: native.release,
    addListener: native.listen,
  }),
}));
vi.mock('./auth', () => ({
  getSignedInUser: () => accounts.user,
  expiredUserId: () => accounts.expired,
  currentPath: () => accounts.path,
}));

import { watchNativeShares } from './nativeShares';
import { claimWebShare, onShareArrived } from './shareClaims';
import {
  clearIncomingShares,
  finishIncomingShare,
  getIncomingShare,
  readSharedFiles,
} from './shareInbox';

const pending = (...shares: object[]) =>
  native.getPending.mockResolvedValue({
    shares: shares.map((share) => ({ title: '', text: '', files: [], ...share })),
  });

let arrived: string[];
let fail: ReturnType<typeof vi.fn<(error: string) => void>>;
let stops: (() => void)[] = [];
function watch() {
  stops.push(watchNativeShares(fail));
}
const acknowledged = (id: string) =>
  vi.waitFor(() => expect(native.acknowledge).toHaveBeenCalledWith({ id }));

beforeEach(() => {
  for (const stop of stops) stop();
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.stubGlobal('indexedDB', new IDBFactory());
  // It reaches the tests in other threads.
  vi.stubGlobal('BroadcastChannel', undefined);
  native.platform.mockReturnValue('android');
  native.listen.mockResolvedValue({ remove: native.remove });
  accounts.user = { id: 'one' };
  accounts.expired = null;
  accounts.path = '/';
  arrived = [];
  fail = vi.fn();
  stops = [onShareArrived((id) => arrived.push(id))];
});

it('keeps a share for the account in use before Android lets go of it', async () => {
  const id = uuidv7();
  pending({ id, title: 'Example', text: 'https://example.com' });
  native.acknowledge.mockImplementationOnce(async () => {
    expect(await getIncomingShare(id)).toMatchObject({ title: 'Example', userId: 'one' });
  });
  watch();
  await acknowledged(id);
  expect(arrived).toEqual([id]);
  expect(fail).not.toHaveBeenCalled();
});

it('does not show a share again that was saved or canceled', async () => {
  const id = uuidv7();
  pending({ id, text: 'Words' });
  watch();
  await acknowledged(id);
  await finishIncomingShare(id, 'one', true);
  native.acknowledge.mockClear();
  arrived.length = 0;
  watch();
  await acknowledged(id);
  expect(arrived).toEqual([]);
  expect(await getIncomingShare(id)).toMatchObject({ complete: true, text: '' });
});

it('leaves a share with Android when the device cannot store it', async () => {
  vi.stubGlobal('indexedDB', {
    open: () => {
      throw new Error('No storage');
    },
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  pending({ id: uuidv7(), text: 'Words' });
  watch();
  await vi.waitFor(() => expect(fail).toHaveBeenCalledWith('storage'));
  expect(native.acknowledge).not.toHaveBeenCalled();
  expect(arrived).toEqual([]);
});

it('says what is wrong with a share once, and goes on with the next', async () => {
  const [file, blank, good] = [uuidv7(), uuidv7(), uuidv7()];
  pending({ id: file, error: 'files' }, { id: blank, text: '\u0000' }, { id: good, text: 'Words' });
  // Android has let go of them by the time that it is asked again.
  const { shares } = await native.getPending();
  native.getPending.mockResolvedValue({ shares: [] }).mockResolvedValueOnce({ shares });
  watch();
  await acknowledged(good);
  expect(fail.mock.calls).toEqual([['files'], ['empty']]);
  expect(arrived).toEqual([good]);
});

it('waits for whoever signs in, or for the account whose session ended', async () => {
  accounts.user = null;
  const early = uuidv7();
  pending({ id: early, text: 'Words' });
  watch();
  await acknowledged(early);
  expect(await getIncomingShare(early)).toMatchObject({ userId: null });
  expect(await claimWebShare(early)).toBe('unclaimed');

  accounts.expired = 'one';
  const late = uuidv7();
  pending({ id: late, text: 'Words' });
  watch();
  await acknowledged(late);
  expect(await getIncomingShare(late)).toMatchObject({ userId: 'one' });

  // Somebody else signs in.
  accounts.user = { id: 'two' };
  expect(await claimWebShare(late)).toBe('other');
  expect(await claimWebShare(early)).toBe('mine');
  expect(await claimWebShare(uuidv7())).toBe('gone');
});

it('is for the account that the sign-in page asks for, or else the one in use', async () => {
  accounts.expired = 'expired';
  accounts.path = '/login';
  const [there, inApp] = [uuidv7(), uuidv7()];
  pending({ id: there, text: 'Words' });
  watch();
  await acknowledged(there);
  accounts.path = '/w/workspace/board';
  pending({ id: inApp, text: 'Words' });
  watch();
  await acknowledged(inApp);
  expect(await getIncomingShare(there)).toMatchObject({ userId: 'expired' });
  expect(await getIncomingShare(inApp)).toMatchObject({ userId: 'one' });
});

it('leaves the plugin alone in a browser', () => {
  native.platform.mockReturnValue('web');
  watch();
  expect(native.listen).not.toHaveBeenCalled();
});

describe('files', () => {
  const files = new Map<string, Blob>();
  beforeEach(() => {
    files.clear();
    vi.stubGlobal('fetch', async (path: string) => {
      const blob = files.get(path.replace('app:', ''));
      return new Response(blob, { status: blob ? 200 : 404 });
    });
  });
  const file = (changes: object = {}) => ({
    id: uuidv7(),
    name: 'a.txt',
    type: 'text/plain',
    size: null,
    ready: false,
    ...changes,
  });
  const copied = (content: string, changes: object = {}) => {
    const made = file({ size: content.length, ready: true, ...changes });
    files.set(made.id, new Blob([content]));
    return { ...made, path: made.id };
  };
  const afterPauses = (check: () => void) =>
    vi.waitFor(() => {
      vi.advanceTimersByTime(2000);
      check();
    });
  const changedNatively = () => native.listen.mock.calls.at(-1)?.[1]({});

  it('opens a share before its files are copied, and moves each as it is', async () => {
    const id = uuidv7();
    const [first, second] = [copied('one'), file({ name: 'b.txt' })];
    pending({ id, files: [first, second] });
    watch();
    await vi.waitFor(() => expect(native.release).toHaveBeenCalledWith({ id, fileId: first.id }));
    expect(arrived).toEqual([id]);
    expect(native.take).toHaveBeenCalledWith({ id });
    expect(native.acknowledge).not.toHaveBeenCalled();
    expect((await getIncomingShare(id))?.files.map(({ ready }) => ready)).toEqual([true, false]);

    files.set(second.id, new Blob(['two']));
    pending({ id, taken: true, files: [{ ...second, size: 3, path: second.id }] });
    changedNatively();
    await acknowledged(id);
    const blobs = await readSharedFiles([first.id, second.id]);
    expect(await blobs.get(second.id)?.text()).toBe('two');
    expect(blobs.get(second.id)?.type).toBe('text/plain');
    expect(arrived).toEqual([id]);
  });

  it('leaves out what was not copied whole', async () => {
    const id = uuidv7();
    const cut = copied('half', { name: 'cut.txt', size: 8 });
    const gone = { ...copied('x', { name: 'gone.txt' }), path: 'nowhere' };
    pending({
      id,
      files: [copied('good'), cut, gone, file({ name: 'big.mp4', problem: 'large' })],
    });
    watch();
    await acknowledged(id);
    const share = await getIncomingShare(id);
    expect(share?.files.map(({ name }) => name)).toEqual(['a.txt']);
    expect(share?.refused).toEqual([
      { name: 'big.mp4', reason: 'large' },
      { name: 'cut.txt', reason: 'unreadable' },
      { name: 'gone.txt', reason: 'unreadable' },
    ]);
  });

  it('goes on after a file that could not be moved', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = uuidv7();
    const bad = copied('bad', { name: 'bad.txt' });
    const read = fetch;
    vi.stubGlobal('fetch', async (path: string) => {
      if (path.includes(bad.id)) throw new Error('Failed to fetch');
      return read(path);
    });
    pending({ id, files: [bad, copied('good')] });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    watch();
    await afterPauses(() => expect(native.acknowledge).toHaveBeenCalledWith({ id }));
    expect(await getIncomingShare(id)).toMatchObject({
      files: [{ name: 'a.txt', ready: true }],
      refused: [{ name: 'bad.txt', reason: 'storage' }],
    });
  });

  it('tries again while the WebView has no room for another file', async () => {
    const id = uuidv7();
    const video = copied('video');
    const read = fetch;
    const full = vi
      .fn(read)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', full);
    pending({ id, files: [video] });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    watch();
    await vi.waitFor(() => expect(full).toHaveBeenCalledOnce());
    // Android's copy is the only one so far.
    expect(native.release).not.toHaveBeenCalled();
    await afterPauses(() => expect(native.acknowledge).toHaveBeenCalledWith({ id }));
    expect(await getIncomingShare(id)).toMatchObject({ files: [{ ready: true }], refused: [] });
  });

  it('says why when nothing of a share is left', async () => {
    const id = uuidv7();
    pending({ id, files: [file({ problem: 'large' })] });
    watch();
    await acknowledged(id);
    expect(fail).toHaveBeenCalledExactlyOnceWith('large');
    expect(arrived).toEqual([]);
  });

  it('has Android stop copying a share that is canceled', async () => {
    const id = uuidv7();
    pending({ id, files: [file()] });
    watch();
    await vi.waitFor(() => expect(arrived).toEqual([id]));
    await finishIncomingShare(id, 'one', true);
    await acknowledged(id);
  });

  it('gives the next account nothing of one that signed out', async () => {
    const id = uuidv7();
    const share = { id, files: [file()] };
    pending(share);
    watch();
    await vi.waitFor(() => expect(native.take).toHaveBeenCalled());
    pending({ ...share, taken: true });
    accounts.user = { id: 'two' };
    await clearIncomingShares('one');
    await acknowledged(id);
    expect(await getIncomingShare(id)).toBeNull();
  });

  it('does not wait for files that Android has lost', async () => {
    const id = uuidv7();
    pending({ id, text: 'Words', files: [file()] });
    watch();
    await vi.waitFor(() => expect(native.take).toHaveBeenCalled());
    // The app starts again.
    for (const stop of stops) stop();
    pending();
    watch();
    await vi.waitFor(async () =>
      expect(await getIncomingShare(id)).toMatchObject({
        files: [],
        refused: [{ reason: 'unreadable' }],
      }),
    );
  });
});

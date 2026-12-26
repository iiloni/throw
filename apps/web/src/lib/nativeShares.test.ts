// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { uuidv7 } from 'uuidv7';
import { beforeEach, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  platform: vi.fn(() => 'android'),
  getPending: vi.fn(),
  acknowledge: vi.fn(async (_: { id: string }) => {}),
  listen: vi.fn(),
  remove: vi.fn(async () => {}),
}));
const accounts = vi.hoisted(() => ({
  user: null as { id: string } | null,
  expired: null as string | null,
  path: '/',
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: native.platform },
  registerPlugin: () => ({
    getPending: native.getPending,
    acknowledge: native.acknowledge,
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
import { finishIncomingShare, getIncomingShare } from './shareInbox';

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
  vi.clearAllMocks();
  vi.stubGlobal('indexedDB', new IDBFactory());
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

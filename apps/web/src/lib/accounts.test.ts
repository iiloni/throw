import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type SuccessContext = { response: Response; request: { url: string }; data: unknown };
const mocks = vi.hoisted(() => ({
  success: undefined as ((context: SuccessContext) => void) | undefined,
  serverSignOut: vi.fn(async (_options?: unknown) => ({})),
  stopRinging: vi.fn(async (_account: unknown) => {}),
  clearLocalData: vi.fn(async (_goesOn?: () => Promise<boolean>) => {}),
  storing: vi.fn(async () => {}),
  deleteLocalDatabase: vi.fn(async (_userId: string, _goesOn?: () => Promise<boolean>) => {}),
  deleteOutbox: vi.fn((_userId: string) => {}),
  clearIncomingShares: vi.fn(async (_userId: string, _options?: object) => {}),
  queuedWriteIds: vi.fn(async (_userId: string): Promise<string[]> => []),
  unattachedFileIds: vi.fn(async (_userId: string): Promise<string[]> => []),
  assign: vi.fn((_url: string | URL) => {}),
  reload: vi.fn(() => {}),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'http://server' }));
vi.mock('better-auth/react', () => ({
  createAuthClient: (options: {
    fetchOptions: { onSuccess: (context: SuccessContext) => void };
  }) => {
    mocks.success = options.fetchOptions.onSuccess;
    return { signOut: mocks.serverSignOut };
  },
}));
vi.mock('./push', () => ({ resumePush: async () => {}, stopRinging: mocks.stopRinging }));
vi.mock('./collections', () => ({
  clearLocalData: mocks.clearLocalData,
  waitForPendingWritesStored: () => mocks.storing(),
}));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: mocks.deleteLocalDatabase,
  deleteOutbox: mocks.deleteOutbox,
  isInUse: (error: unknown) => error instanceof DOMException,
  queuedWriteIds: mocks.queuedWriteIds,
}));
vi.mock('./shareInbox', () => ({
  clearIncomingShares: mocks.clearIncomingShares,
  unattachedFileIds: mocks.unattachedFileIds,
}));
vi.mock('./pageLoad', () => ({ loadPage: mocks.assign, reloadPage: mocks.reload }));

const first = { id: 'first-user', name: 'First', email: 'first@example.com' };
const second = { id: 'second-user', name: '', email: 'second@example.com' };

let auth: typeof import('./auth');
let accounts: typeof import('./accounts');
let reloads: typeof import('./useUpdateReloadBlocked');
const { assign, reload } = mocks;

/** Loads the page again, at `path`: a page keeps the account it was loaded for until then. */
async function load(path = '/') {
  window.history.replaceState(null, '', path);
  vi.resetModules();
  auth = await import('./auth');
  accounts = await import('./accounts');
  reloads = await import('./useUpdateReloadBlocked');
}

function signIn(token: string, user: typeof first) {
  mocks.success?.({
    response: new Response(null, { headers: { 'set-auth-token': token } }),
    request: { url: 'http://server/api/auth/sign-in/email' },
    data: { user },
  });
}

/** Both accounts signed in, on a page loaded for the second. */
async function signInBoth() {
  await load();
  signIn('first-token', first);
  await load();
  signIn('second-token', second);
  await load();
}

const keysOf = (userId: string) => [
  `throw-comment:http://server:${userId}:task-1`,
  `throw-description:http://server:${userId}:task-1`,
  `throw-refusals:http://server:${userId}:task-1`,
  `throw-navigation-${userId}`,
  `throw-push:${userId}`,
  `throw-notification-settings:http://server:${userId}`,
];

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}')),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('signing out', () => {
  it('signs out another account, deleting only its data, and stays on this page', async () => {
    await signInBoth();
    for (const key of [...keysOf(first.id), ...keysOf(second.id)]) localStorage.setItem(key, '1');
    const fetchMock = vi.fn(async () => new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);

    const account = auth.getAccounts().find(({ user }) => user.id === first.id);
    if (!account) throw new Error('First account is not listed');
    localStorage.setItem('throw-expired-user', 'long-gone');
    // Another tab most recently selected the account being removed.
    auth.activateAccount(first.id);
    await accounts.signOutAccount(account);

    expect(fetchMock).toHaveBeenCalledWith(
      'http://server/api/auth/sign-out',
      expect.objectContaining({
        credentials: 'omit',
        headers: expect.objectContaining({ Authorization: 'Bearer first-token' }),
      }),
    );
    expect(mocks.deleteLocalDatabase).toHaveBeenCalledWith(first.id, expect.any(Function));
    expect(mocks.deleteOutbox).toHaveBeenCalledWith(first.id);
    expect(mocks.clearIncomingShares).toHaveBeenCalledExactlyOnceWith(first.id);
    expect(auth.expiredUserId()).toBeNull();
    expect(mocks.clearLocalData).not.toHaveBeenCalled();
    for (const key of keysOf(first.id)) expect(localStorage.getItem(key)).toBeNull();
    for (const key of keysOf(second.id)) expect(localStorage.getItem(key)).toBe('1');
    expect(auth.getAccounts()).toEqual([{ user: second, token: 'second-token' }]);
    expect(auth.getSignedInUser()).toEqual(second);
    expect(assign).not.toHaveBeenCalled();
    sessionStorage.clear();
    await load();
    expect(auth.getSignedInUser()).toEqual(second);
  });

  it('keeps a new session and its data when it replaces one still signing out', async () => {
    await signInBoth();
    const account = auth.getAccounts()[0];
    if (!account) throw new Error('Missing account');
    let finish = () => {};
    const response = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => response),
    );
    const leaving = accounts.signOutAccount(account);
    signIn('fresh-token', first);
    finish();
    await leaving;
    // Stored a moment later, for a tab that is slow to hear of it.
    await vi.waitFor(
      () => expect(auth.getAccounts()).toContainEqual({ user: first, token: 'fresh-token' }),
      { timeout: 3000 },
    );
    expect(mocks.deleteLocalDatabase).not.toHaveBeenCalled();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  });

  it('carries on as the account left after signing out the one in use', async () => {
    await signInBoth();
    for (const key of [...keysOf(first.id), ...keysOf(second.id)]) localStorage.setItem(key, '1');
    await accounts.signOutCurrentAccount();
    expect(mocks.serverSignOut).toHaveBeenCalledOnce();
    expect(mocks.clearLocalData).toHaveBeenCalledOnce();
    // The next account must not get a share that came while this one was in use.
    expect(mocks.clearIncomingShares).toHaveBeenCalledExactlyOnceWith(second.id, {
      unclaimed: true,
    });
    for (const key of keysOf(second.id)) expect(localStorage.getItem(key)).toBeNull();
    for (const key of keysOf(first.id)) expect(localStorage.getItem(key)).toBe('1');
    expect(auth.getAccounts()).toEqual([{ user: first, token: 'first-token' }]);
    expect(localStorage.getItem('throw-auth-token')).toBe('first-token');
    // One account left: its addresses carry no number.
    expect(assign).toHaveBeenCalledWith('/');
  });

  it('goes to sign in once no account is left', async () => {
    await load();
    signIn('first-token', first);
    await load();
    await accounts.signOutCurrentAccount();
    expect(auth.getAccounts()).toEqual([]);
    expect(assign).toHaveBeenCalledWith('/login');
  });

  // A second more than the server gets: this tab may have slept (`stillMarked`).
  describe('while the server never answers', () => {
    const never = () => new Promise<never>(() => {});
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
      vi.useRealTimers();
      mocks.serverSignOut.mockImplementation(async () => ({}));
      mocks.stopRinging.mockImplementation(async () => {});
    });
    /** Taking the browser off the server's push list gives up after its own five seconds. */
    const pushHangs = () =>
      mocks.stopRinging.mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, 5000)),
      );

    it.each([false, true])('leaves the account in use in six seconds, push: %s', async (push) => {
      await signInBoth();
      mocks.serverSignOut.mockImplementation(never);
      if (push) pushHangs();
      void accounts.signOutCurrentAccount();
      await vi.advanceTimersByTimeAsync(4900);
      expect(mocks.clearLocalData).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1200);
      // Asked even with no time left to wait, with the token that is then forgotten here.
      expect(mocks.serverSignOut).toHaveBeenCalledWith({
        fetchOptions: { auth: { type: 'Bearer', token: 'second-token' }, keepalive: true },
      });
      expect(mocks.clearLocalData).toHaveBeenCalledOnce();
      expect(auth.getAccounts()).toEqual([{ user: first, token: 'first-token' }]);
      expect(assign).toHaveBeenCalledWith('/');
    });

    it('ends the session although the reminders cannot be stopped', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      await signInBoth();
      mocks.stopRinging.mockRejectedValueOnce(new Error('No bridge'));
      await accounts.signOutCurrentAccount();
      expect(mocks.serverSignOut).toHaveBeenCalledOnce();
      expect(auth.getAccounts()).toEqual([{ user: first, token: 'first-token' }]);
      log.mockRestore();
    });

    it('leaves although the browser never lets go of its push subscription', async () => {
      await signInBoth();
      mocks.stopRinging.mockImplementation(never);
      void accounts.signOutCurrentAccount();
      await vi.advanceTimersByTimeAsync(7100);
      expect(mocks.serverSignOut).toHaveBeenCalledOnce();
      expect(auth.getAccounts()).toEqual([{ user: first, token: 'first-token' }]);
    });

    it('leaves another account in six seconds, push included', async () => {
      await signInBoth();
      const fetchMock = vi.fn(never);
      vi.stubGlobal('fetch', fetchMock);
      pushHangs();
      void accounts.signOutAccount({ user: first, token: 'first-token' });
      await vi.advanceTimersByTimeAsync(6100);
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(auth.getAccounts()).toEqual([{ user: second, token: 'second-token' }]);
    });
  });

  it('finishes although another tab has the database open', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await signInBoth();
    mocks.clearLocalData.mockRejectedValueOnce(new DOMException('', 'NoModificationAllowedError'));
    await accounts.signOutCurrentAccount();
    expect(auth.getAccounts()).toEqual([{ user: first, token: 'first-token' }]);
    expect(assign).toHaveBeenCalledWith('/');
    // For that tab, which deletes the database as it leaves.
    expect(localStorage.getItem(auth.removedKey(second.id))).toBe('true');
  });

  describe('cut short', () => {
    /** Another tab is signing this page's account out, and holds the lock until `end`. */
    async function signingOutElsewhere(as = 'true') {
      let end = () => {};
      const held = new Promise<void>((resolve) => {
        end = resolve;
      });
      Object.defineProperty(navigator, 'locks', {
        configurable: true,
        value: {
          request: async (
            name: string,
            options: unknown,
            run = options as (lock: object) => unknown,
          ) => {
            if (name.endsWith(':running')) await held;
            return run({});
          },
        },
      });
      await signInBoth();
      const mark = auth.removedKey(second.id);
      localStorage.setItem(mark, as);
      const stop = accounts.followAccountChanges();
      return { end, stop, marked: () => localStorage.getItem(mark) === 'true' };
    }
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(navigator, 'locks');
    });

    it('lets the account write again, but not while a tab is still at it', async () => {
      const { end, stop, marked } = await signingOutElsewhere();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(marked()).toBe(true);
      end();
      await vi.advanceTimersByTimeAsync(2000);
      expect(marked()).toBe(false);
      expect(auth.getAccounts()).toHaveLength(2);
      expect(mocks.clearLocalData).not.toHaveBeenCalled();
      stop();
    });

    it('while it counted the changes lets the account go on too', async () => {
      const { end, stop } = await signingOutElsewhere('counting 1');
      await vi.advanceTimersByTimeAsync(20_000);
      expect(localStorage.getItem(auth.removedKey(second.id))).toBe('counting 1');
      end();
      await vi.advanceTimersByTimeAsync(2000);
      expect(localStorage.getItem(auth.removedKey(second.id))).toBeNull();
      expect(auth.getAccounts()).toHaveLength(2);
      stop();
    });

    it('is not what a finished sign-out was, though its last change arrives late', async () => {
      const { end, stop, marked } = await signingOutElsewhere();
      end();
      await vi.advanceTimersByTimeAsync(100);
      auth.forgetAccount(second.id);
      await vi.advanceTimersByTimeAsync(2000);
      expect(marked()).toBe(true);
      stop();
    });
  });

  it('that may still be running is given time before it is dropped where there are no locks', async () => {
    await signInBoth();
    localStorage.setItem(auth.removedKey(second.id), 'true');
    await load();
    vi.useFakeTimers();
    try {
      const stop = accounts.followAccountChanges();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(localStorage.getItem(auth.removedKey(second.id))).toBe('true');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(localStorage.getItem(auth.removedKey(second.id))).toBeNull();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('that begins to count is not dropped in place of one that was cut short, without locks', async () => {
    await signInBoth();
    const mark = auth.removedKey(second.id);
    localStorage.setItem(mark, 'counting 1');
    vi.useFakeTimers();
    try {
      const stop = accounts.followAccountChanges();
      await vi.advanceTimersByTimeAsync(20_000);
      localStorage.setItem(mark, 'counting 2');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(localStorage.getItem(mark)).toBe('counting 2');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(localStorage.getItem(mark)).toBeNull();
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('that left a database behind', () => {
    const marked = (userId: string) => localStorage.getItem(auth.removedKey(userId)) === 'true';

    it('is finished as the app next starts, and tried again until it is', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await signInBoth();
      localStorage.setItem(auth.removedKey('gone'), 'true');
      mocks.deleteLocalDatabase.mockRejectedValueOnce(new Error('Open in another tab'));
      await accounts.finishSignOuts();
      expect(marked('gone')).toBe(true);
      // Its queued changes and files do not wait for the database.
      expect(mocks.deleteOutbox).toHaveBeenCalledExactlyOnceWith('gone');
      await accounts.finishSignOuts();
      expect(mocks.deleteLocalDatabase).toHaveBeenCalledTimes(2);
      expect(mocks.deleteLocalDatabase).toHaveBeenLastCalledWith('gone', expect.any(Function));
      expect(marked('gone')).toBe(false);
    });

    describe('still in use by a tab that is closing', () => {
      const inUse = () => new DOMException('In use', 'NoModificationAllowedError');
      beforeEach(async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        await signInBoth();
        localStorage.setItem(auth.removedKey('gone'), 'true');
        vi.useFakeTimers();
      });
      afterEach(() => {
        vi.useRealTimers();
        mocks.deleteLocalDatabase.mockReset().mockImplementation(async () => {});
      });

      it('is deleted a moment later, without another start', async () => {
        mocks.deleteLocalDatabase.mockRejectedValueOnce(inUse());
        const finished = accounts.finishSignOuts();
        await vi.advanceTimersByTimeAsync(0);
        expect(marked('gone')).toBe(true);
        await vi.advanceTimersByTimeAsync(200);
        await finished;
        expect(marked('gone')).toBe(false);
        expect(mocks.deleteLocalDatabase).toHaveBeenCalledTimes(2);
        expect(console.warn).not.toHaveBeenCalled();
      });

      it('is deleted a moment after another account signs out, which loads no page', async () => {
        mocks.deleteLocalDatabase.mockRejectedValueOnce(inUse()).mockRejectedValueOnce(inUse());
        await accounts.signOutAccount({ user: first, token: 'first-token' });
        expect(auth.getAccounts()).toEqual([{ user: second, token: 'second-token' }]);
        expect(marked(first.id)).toBe(true);
        await vi.advanceTimersByTimeAsync(3000);
        expect(marked(first.id)).toBe(false);
        expect(assign).not.toHaveBeenCalled();
      });

      it('is left to the next start if it is never let go, and holds up no other', async () => {
        localStorage.setItem(auth.removedKey('other'), 'true');
        mocks.deleteLocalDatabase.mockImplementation(async (userId) => {
          if (userId === 'gone') throw inUse();
        });
        const finished = accounts.finishSignOuts();
        await vi.advanceTimersByTimeAsync(0);
        expect(marked('other')).toBe(false);
        await vi.advanceTimersByTimeAsync(3000);
        await finished;
        expect(marked('gone')).toBe(true);
        expect(console.warn).toHaveBeenCalledOnce();
        const tries = mocks.deleteLocalDatabase.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.deleteLocalDatabase).toHaveBeenCalledTimes(tries);
      });

      it('is kept once its account has signed in again', async () => {
        mocks.deleteLocalDatabase.mockRejectedValue(inUse());
        const finished = accounts.finishSignOuts();
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.deleteLocalDatabase).toHaveBeenCalledOnce();
        signIn('new-token', { id: 'gone', name: '', email: 'gone@example.com' });
        await vi.advanceTimersByTimeAsync(3000);
        await finished;
        expect(mocks.deleteLocalDatabase).toHaveBeenCalledOnce();
        expect(mocks.deleteOutbox).toHaveBeenCalledOnce();
      });
    });

    it('is no reason to touch an account that is signed in', async () => {
      await signInBoth();
      localStorage.setItem(auth.removedKey(first.id), 'true');
      await accounts.finishSignOuts();
      expect(mocks.deleteLocalDatabase).not.toHaveBeenCalled();
      expect(mocks.deleteOutbox).not.toHaveBeenCalled();
      expect(marked(first.id)).toBe(true);
    });
  });

  describe('unsynced changes', () => {
    async function bothAccounts() {
      await signInBoth();
      const [other, inUse] = auth.getAccounts();
      if (!other || !inUse) throw new Error('Accounts are not listed');
      return { other, inUse, status: await import('./syncStatus') };
    }

    it('are what the outbox of an account not in use holds', async () => {
      const { other, status } = await bothAccounts();
      status.addPendingWrite('of-this-page');
      mocks.queuedWriteIds.mockResolvedValueOnce(['1', '2']);
      expect(await accounts.unsyncedChanges(other)).toBe(2);
      expect(mocks.queuedWriteIds).toHaveBeenCalledWith(first.id);
    });

    it('include what another tab has queued for the account in use', async () => {
      const { inUse, status } = await bothAccounts();
      mocks.queuedWriteIds.mockResolvedValue(['1', '2', '3']);
      expect(await accounts.unsyncedChanges(inUse)).toBe(3);
      // A tab without the outbox sends its own write straight away.
      status.addPendingWrite('direct');
      expect(await accounts.unsyncedChanges(inUse)).toBe(4);
      mocks.queuedWriteIds.mockResolvedValue([]);
    });

    it('include the files of a saved share that are yet to be attached', async () => {
      const { other, inUse } = await bothAccounts();
      for (const account of [other, inUse]) {
        mocks.queuedWriteIds.mockResolvedValueOnce(['task']);
        mocks.unattachedFileIds.mockResolvedValueOnce(['a', 'b']);
        expect(await accounts.unsyncedChanges(account)).toBe(3);
      }
    });

    it('leave out what the server has, whichever tab sent it', async () => {
      const { inUse, status } = await bothAccounts();
      status.addPendingWrite('here');
      // Found in the outbox as this page loaded, and sent since by the tab that keeps it.
      status.addPendingWrite('there', { elsewhere: true });
      mocks.queuedWriteIds.mockResolvedValueOnce(['here']);
      expect(await accounts.unsyncedChanges(inUse)).toBe(1);
      status.settlePendingWrite('here');
      // Sent, and about to leave the outbox.
      mocks.queuedWriteIds.mockResolvedValueOnce(['here']);
      expect(await accounts.unsyncedChanges(inUse)).toBe(0);
    });

    it('are unknown, not none, when the outbox cannot be read', async () => {
      const { other, inUse } = await bothAccounts();
      for (const account of [other, inUse]) {
        mocks.queuedWriteIds.mockRejectedValueOnce(new Error('Outbox unavailable'));
        await expect(accounts.unsyncedChanges(account)).rejects.toThrow('Outbox unavailable');
      }
    });
  });
});

describe.each([
  ['in use', 1],
  ['not in use', 0],
])('the changes of an account %s, counted again as its sign-out is confirmed', (_, index) => {
  const ids = (count: number) => Array.from({ length: count }, (_, id) => `write-${id}`);
  async function open() {
    await signInBoth();
    const account = auth.getAccounts()[index];
    if (!account) throw new Error('Missing account');
    const mark = `throw-account-removed:${account.user.id}`;
    return { account, marked: () => localStorage.getItem(mark) };
  }
  function expectNothingDone() {
    expect(mocks.stopRinging).not.toHaveBeenCalled();
    expect(mocks.serverSignOut).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.clearLocalData).not.toHaveBeenCalled();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
    expect(mocks.clearIncomingShares).not.toHaveBeenCalled();
    expect(auth.getAccounts()).toHaveLength(2);
    expect(assign).not.toHaveBeenCalled();
  }

  it('stop it when there are more, and the account stays as it was', async () => {
    const { account, marked } = await open();
    const seen: (string | null)[] = [];
    mocks.queuedWriteIds.mockImplementationOnce(async () => {
      seen.push(marked());
      return ids(3);
    });
    expect(await accounts.signOutAccount(account, 2)).toEqual({ pending: 3 });
    // No tab saves any while they are counted, and none takes that for a sign-out.
    expect(seen).toEqual([expect.stringMatching(/^counting /)]);
    expect(marked()).toBeNull();
    expectNothingDone();
  });

  it('stop it when they cannot be counted', async () => {
    const { account, marked } = await open();
    mocks.queuedWriteIds.mockRejectedValueOnce(new Error('Locked'));
    expect(await accounts.signOutAccount(account, 2)).toEqual({ pending: null });
    expect(marked()).toBeNull();
    expectNothingDone();
  });

  it.each([
    ['as many', 2],
    ['fewer', 1],
  ])('do not stop it when there are %s', async (_, count) => {
    const { account } = await open();
    mocks.queuedWriteIds.mockResolvedValueOnce(ids(count));
    expect(await accounts.signOutAccount(account, 2)).toBeNull();
    expect(auth.getAccounts()).toHaveLength(1);
  });

  it('are not counted when any number may be lost', async () => {
    const { account } = await open();
    expect(await accounts.signOutAccount(account, null)).toBeNull();
    expect(mocks.queuedWriteIds).not.toHaveBeenCalled();
    expect(auth.getAccounts()).toHaveLength(1);
  });

  it('are let go of when it fails, for them to be sent', async () => {
    const { account, marked } = await open();
    const seen: (string | null)[] = [];
    const { onSignOutMark } = await import('./signOutMark');
    const stop = onSignOutMark(() => seen.push(marked()));
    const broken = () => {
      throw new Error('Broken');
    };
    if (index === 1) mocks.serverSignOut.mockImplementationOnce(broken);
    else vi.stubGlobal('fetch', vi.fn(broken));
    await expect(accounts.signOutAccount(account, null)).rejects.toThrow('Broken');
    stop();
    // This tab hears of both, which the browser would not tell it.
    expect(seen).toEqual(['true', null]);
    expect(mocks.clearLocalData).not.toHaveBeenCalled();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
    expect(auth.getAccounts()).toHaveLength(2);
  });
});

/** A sign-in does not wait for good for a tab that is stuck (`storeSession`). */
describe('an account that signs in again while a tab is deleting its data', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    mocks.clearIncomingShares.mockReset().mockImplementation(async () => {});
  });
  const draft = (userId: string) => `throw-comment:http://server:${userId}:task-1`;

  // Its outbox goes with `clearLocalData`.
  const signOutCurrent = () => accounts.signOutCurrentAccount();

  /** Has `step` hang, and the account sign in again and write something before it goes on. */
  async function signInDuring(
    step: { mockImplementationOnce: (run: () => Promise<void>) => unknown },
    user: typeof first,
    begin: () => unknown,
  ) {
    let goOn = () => {};
    const stuck = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          goOn = resolve;
        }),
    );
    step.mockImplementationOnce(stuck);
    void begin();
    await vi.advanceTimersByTimeAsync(100);
    expect(stuck).toHaveBeenCalledOnce();
    signIn('new-token', user);
    await vi.advanceTimersByTimeAsync(1100);
    localStorage.setItem(draft(user.id), 'new');
    // What its user agreed to lose is gone by then, and only that.
    if (begin !== signOutCurrent) expect(mocks.deleteOutbox).toHaveBeenCalledOnce();
    mocks.deleteOutbox.mockClear();
    goOn();
    await vi.advanceTimersByTimeAsync(5000);
  }
  function expectKept(user: typeof first) {
    expect(auth.getAccounts()).toContainEqual({ user, token: 'new-token' });
    expect(localStorage.getItem(draft(user.id))).toBe('new');
    expect(localStorage.getItem(auth.removedKey(user.id))).toBeNull();
    expect(mocks.deleteOutbox).not.toHaveBeenCalled();
  }

  it.each(['clearLocalData', 'clearIncomingShares'] as const)(
    'keeps what is new when it was the account in use, at %s',
    async (step) => {
      await signInBoth();
      await signInDuring(mocks[step], second, signOutCurrent);
      expectKept(second);
      expect(mocks.clearIncomingShares).toHaveBeenCalledTimes(step === 'clearLocalData' ? 0 : 1);
      // What the page had is gone.
      expect(assign).toHaveBeenCalledOnce();
    },
  );

  it.each(['deleteLocalDatabase', 'clearIncomingShares'] as const)(
    'keeps what is new when it was another account, at %s',
    async (step) => {
      await signInBoth();
      await signInDuring(mocks[step], first, () =>
        accounts.signOutAccount({ user: first, token: 'first-token' }),
      );
      expectKept(first);
      expect(mocks.clearIncomingShares).toHaveBeenCalledTimes(
        step === 'deleteLocalDatabase' ? 0 : 1,
      );
    },
  );

  it.each(['deleteLocalDatabase', 'clearIncomingShares'] as const)(
    'keeps what is new when a later start was finishing its sign-out, at %s',
    async (step) => {
      await signInBoth();
      auth.forgetAccount(first.id);
      localStorage.setItem(auth.removedKey(first.id), 'true');
      await signInDuring(mocks[step], first, () => accounts.finishSignOuts());
      expectKept(first);
      expect(mocks.clearIncomingShares).toHaveBeenCalledTimes(
        step === 'deleteLocalDatabase' ? 0 : 1,
      );
    },
  );

  it('has a tab that was leaving it delete no more', async () => {
    await signInBoth();
    localStorage.setItem(auth.removedKey(second.id), 'true');
    auth.forgetAccount(second.id);
    let goesOn: (() => Promise<boolean>) | undefined;
    mocks.clearLocalData.mockImplementationOnce(async (asked?: typeof goesOn) => {
      goesOn = asked;
      expect(await asked?.()).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 3000));
    });
    const stop = accounts.followAccountChanges();
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.advanceTimersByTimeAsync(100);
    signIn('new-token', second);
    await vi.advanceTimersByTimeAsync(1100);
    expect(await goesOn?.()).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(assign).toHaveBeenCalledWith('/');
    stop();
  });
});

describe('switching', () => {
  it('loads the other account’s address and says so once', async () => {
    await signInBoth();
    accounts.switchAccount(first.id, '/settings');
    expect(String(assign.mock.calls[0]?.[0])).toBe(`${window.location.origin}/u/1/settings`);
    expect(localStorage.getItem('throw-auth-token')).toBe('first-token');
    // The page keeps its own account until it loads again.
    expect(auth.getAuthToken()).toBe('second-token');
    await load('/u/1/settings');
    expect(auth.getSignedInUser()).toEqual(first);
    expect(accounts.arrivedBySwitching()).toBe(true);
    expect(accounts.arrivedBySwitching()).toBe(false);
  });

  it('does nothing for the account showing or one not signed in', async () => {
    await signInBoth();
    accounts.switchAccount(second.id);
    accounts.switchAccount('nobody');
    expect(assign).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('following other tabs', () => {
  it('leaves an account signed out elsewhere once no draft is open, deleting its data', async () => {
    await signInBoth();
    const stop = accounts.followAccountChanges();
    const release = reloads.holdUpdateReload();
    // Another tab signs the second account out; it could not delete this page's database.
    localStorage.setItem(`throw-account-removed:${second.id}`, 'true');
    localStorage.setItem('throw-accounts', JSON.stringify([{ user: first, token: 'first-token' }]));
    localStorage.setItem('throw-auth-token', 'first-token');
    localStorage.setItem('throw-user', JSON.stringify(first));
    localStorage.setItem('throw-active-account', first.id);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.dynamicImportSettled();
    expect(assign).not.toHaveBeenCalled();

    expect(mocks.clearLocalData).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/'));
    expect(mocks.clearLocalData).toHaveBeenCalledOnce();
    stop();
  });

  it('loads again once no draft is open when the account has left and is back', async () => {
    await signInBoth();
    const stop = accounts.followAccountChanges();
    const release = reloads.holdUpdateReload();
    const listed = localStorage.getItem('throw-accounts');
    const storageChanged = () =>
      window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    localStorage.setItem(`throw-account-removed:${second.id}`, 'true');
    auth.forgetAccount(second.id);
    storageChanged();
    // It signs in again there. What this page shows was deleted all the same.
    localStorage.removeItem(`throw-account-removed:${second.id}`);
    localStorage.setItem('throw-accounts', listed ?? '');
    storageChanged();
    await vi.dynamicImportSettled();
    expect(reload).not.toHaveBeenCalled();
    // What the draft became has to be stored first, and by then there can be another.
    let store = () => {};
    const storing = () =>
      new Promise<void>((resolve) => {
        store = resolve;
      });
    mocks.storing.mockImplementationOnce(storing).mockRejectedValueOnce(new Error('Not yet'));
    release();
    await vi.waitFor(() => expect(mocks.storing).toHaveBeenCalledOnce());
    const releaseNext = reloads.holdUpdateReload();
    store();
    await vi.dynamicImportSettled();
    expect(reload).not.toHaveBeenCalled();
    releaseNext();
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce(), { timeout: 4000 });
    expect(mocks.storing).toHaveBeenCalledTimes(3);
    expect(mocks.clearLocalData).not.toHaveBeenCalled();
    expect(assign).not.toHaveBeenCalled();
    stop();
  });

  it('stays when another tab only switches account', async () => {
    await signInBoth();
    const stop = accounts.followAccountChanges();
    auth.activateAccount(first.id);
    window.dispatchEvent(new StorageEvent('storage', { storageArea: localStorage }));
    await vi.dynamicImportSettled();
    expect(assign).not.toHaveBeenCalled();
    expect(auth.getSignedInUser()).toEqual(second);
    stop();
  });
});

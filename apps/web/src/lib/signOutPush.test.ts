import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Signing out and the push subscription together: `accounts.ts` over the real `push.ts`. */

type SuccessContext = { response: Response; request: { url: string }; data: unknown };
const mocks = vi.hoisted(() => ({
  success: undefined as ((context: SuccessContext) => void) | undefined,
  serverSignOut: vi.fn(async (): Promise<unknown> => ({})),
  save: vi.fn(async (_body: unknown, _token: string) => ({ ok: true })),
  remove: vi.fn(async (): Promise<unknown> => ({ ok: true })),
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
vi.mock('./compatibility', () => ({
  checkCompatibility: async () => {},
  remindersSupported: () => true,
}));
vi.mock('./api', () => ({
  api: {
    pushKey: async () => ({ publicKey: 'AQID' }),
    savePushSubscription: mocks.save,
    deletePushSubscription: mocks.remove,
  },
}));
vi.mock('./collections', () => ({ clearLocalData: async () => {} }));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: async () => {},
  deleteOutbox: () => {},
  queuedWriteIds: async () => [],
}));
vi.mock('./pageLoad', () => ({ loadPage: () => {}, reloadPage: () => {} }));

const ada = { id: 'ada', name: 'Ada', email: 'ada@example.com' };
const bob = { id: 'bob', name: 'Bob', email: 'bob@example.com' };
const never = () => new Promise<never>(() => {});

let auth: typeof import('./auth');
let accounts: typeof import('./accounts');
let push: typeof import('./push');
let stop = () => {};
let locks = new Map<string, Promise<unknown>>();
let subscribed: string | null;
const subscribe = vi.fn();

async function load() {
  vi.resetModules();
  auth = await import('./auth');
  accounts = await import('./accounts');
  push = await import('./push');
}

/** Starts the app as the shell does, and gives it time to settle. */
async function start() {
  await load();
  stop = accounts.followAccountChanges();
  void push.syncPush();
  await vi.advanceTimersByTimeAsync(3000);
}

/** The tab is gone: nothing it was waiting for happens, and the browser frees its locks. */
function closeTab() {
  stop();
  vi.clearAllTimers();
  locks = new Map();
  mocks.serverSignOut.mockImplementation(async () => ({}));
}

async function signIn(user: typeof ada) {
  await load();
  mocks.success?.({
    response: new Response(null, { headers: { 'set-auth-token': `${user.id}-token` } }),
    request: { url: 'http://server/api/auth/sign-in/email' },
    data: { user },
  });
  // Longer after a sign-out, for other tabs to hear of it first.
  await vi.advanceTimersByTimeAsync(1100);
}

/** Signs out, and closes the tab while the server has yet to end the session. */
async function cutSignOutShort() {
  mocks.serverSignOut.mockImplementation(never);
  void accounts.signOutCurrentAccount();
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.serverSignOut).toHaveBeenCalledOnce();
  closeTab();
}

const savedFor = () => mocks.save.mock.calls.map(([, token]) => token);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  locks = new Map();
  subscribed = null;
  let made = 0;
  subscribe.mockImplementation(async () => {
    subscribed = `https://push.example/${++made}`;
  });
  const current = () => {
    const endpoint = subscribed;
    return endpoint
      ? {
          endpoint,
          options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
          toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
          unsubscribe: async () => {
            subscribed = null;
            return true;
          },
        }
      : null;
  };
  const pushManager = {
    getSubscription: async () => current(),
    subscribe: async () => {
      await subscribe();
      return current();
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager }) },
  });
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, run = options as (lock: object) => unknown) => {
        const result = (locks.get(name) ?? Promise.resolve()).then(() => run({}));
        locks.set(
          name,
          result.catch(() => {}),
        );
        return result;
      },
    },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
});
afterEach(() => {
  closeTab();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'serviceWorker');
  Reflect.deleteProperty(navigator, 'locks');
});

describe('notifications after a sign-out that was cut short', () => {
  /** Ada signed in with notifications on, in an app that is running. */
  async function ringing() {
    await signIn(ada);
    localStorage.setItem('throw-push:ada', 'true');
    await start();
    expect(subscribed).not.toBeNull();
    mocks.save.mockClear();
  }

  it.each([
    ['the browser had unsubscribed', true],
    ['the server had taken the account off', false],
  ])('are on again at the next start, when %s', async (_, offline) => {
    await ringing();
    if (offline) mocks.remove.mockRejectedValueOnce(new Error('offline'));
    await cutSignOutShort();
    expect(subscribed === null).toBe(offline);
    await start();
    expect(subscribed).not.toBeNull();
    expect(savedFor()).toEqual(['ada-token']);
    // And stay on at the one after.
    closeTab();
    await start();
    expect(subscribed).not.toBeNull();
  });

  it('are on again when a second sign-out is cut short before they came back', async () => {
    await ringing();
    await cutSignOutShort();
    await load();
    mocks.serverSignOut.mockClear();
    await cutSignOutShort();
    await start();
    expect(subscribed).not.toBeNull();
    expect(savedFor()).toEqual(['ada-token']);
  });

  it('stay off for an account added since, when the one cut short is signed out', async () => {
    await ringing();
    await cutSignOutShort();
    await signIn(bob);
    await start();
    const account = auth.getAccounts().find(({ user }) => user.id === ada.id);
    if (!account) throw new Error('Ada is not listed');
    vi.stubGlobal('fetch', async () => new Response('{}'));
    void accounts.signOutAccount(account);
    await vi.advanceTimersByTimeAsync(1000);
    expect(auth.getAccounts().map(({ user }) => user.id)).toEqual([bob.id]);
    closeTab();
    await start();
    expect(localStorage.getItem('throw-push:bob')).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('stay off where they were off', async () => {
    await signIn(ada);
    await start();
    await cutSignOutShort();
    await start();
    expect(subscribe).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('stay off, without an error, when the browser refuses to subscribe again', async () => {
    await ringing();
    mocks.remove.mockRejectedValueOnce(new Error('offline'));
    await cutSignOutShort();
    subscribe.mockClear();
    subscribe.mockRejectedValue(new DOMException('', 'NotAllowedError'));
    await start();
    expect(subscribe).toHaveBeenCalled();
    expect(subscribed).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('are on again for every account, those that never left included', async () => {
    await signIn(bob);
    await ringing();
    mocks.remove.mockRejectedValueOnce(new Error('offline'));
    await cutSignOutShort();
    await start();
    expect(subscribed).not.toBeNull();
    expect(new Set(savedFor())).toEqual(new Set(['ada-token', 'bob-token']));
  });

  it('stay off when they were turned off for the browser before the account came back', async () => {
    await signIn(bob);
    await ringing();
    await cutSignOutShort();
    await load();
    await push.disablePush();
    await start();
    expect(subscribed).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('are off once a sign-out finishes, also when the account signs in again', async () => {
    await ringing();
    mocks.remove.mockRejectedValueOnce(new Error('offline'));
    await accounts.signOutCurrentAccount();
    expect(subscribed).toBeNull();
    expect(auth.getAccounts()).toEqual([]);
    expect(localStorage.getItem('throw-push:ada')).toBeNull();
    closeTab();
    await signIn(ada);
    await start();
    expect(subscribed).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

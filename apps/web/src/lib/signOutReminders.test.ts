import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** Signing out and Android's reminders together: `accounts.ts` over the real `push.ts`. */

type SuccessContext = { response: Response; request: { url: string }; data: unknown };
const mocks = vi.hoisted(() => ({
  success: undefined as ((context: SuccessContext) => void) | undefined,
  serverSignOut: vi.fn(async (): Promise<unknown> => ({})),
  /** The phone's own switch, which outlives the page. */
  enabled: false,
  permission: 'granted',
  enable: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android',
    isPluginAvailable: () => true,
  },
  registerPlugin: () => ({
    status: async () => ({ enabled: mocks.enabled, permission: mocks.permission, hour24: true }),
    enable: async () => {
      mocks.enable();
      mocks.enabled = true;
    },
    disable: async () => {
      mocks.enabled = false;
    },
    clear: async () => {
      mocks.enabled = false;
    },
  }),
}));
vi.mock('@capacitor/app', () => ({ App: {} }));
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
vi.mock('./api', () => ({ api: {} }));
vi.mock('./collections', () => ({ clearLocalData: async () => {} }));
vi.mock('./localStore', () => ({
  deleteLocalDatabase: async () => {},
  deleteOutbox: () => {},
  queuedWriteIds: async () => [],
}));
vi.mock('./pageLoad', () => ({ loadPage: () => {}, reloadPage: () => {} }));

let accounts: typeof import('./accounts');
let push: typeof import('./push');
let stop = () => {};

async function load() {
  vi.resetModules();
  await import('./auth');
  accounts = await import('./accounts');
  push = await import('./push');
  // Loaded when they are needed, which the clock of these tests does not wait for.
  await Promise.all([import('./nativeReminders'), import('./collections'), import('./localStore')]);
}

/** The app starts, and gets time to settle. */
async function start() {
  await load();
  stop = accounts.followAccountChanges();
  await vi.advanceTimersByTimeAsync(40_000);
}

async function signIn() {
  await load();
  mocks.success?.({
    response: new Response(null, { headers: { 'set-auth-token': 'ada-token' } }),
    request: { url: 'http://server/api/auth/sign-in/email' },
    data: { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' } },
  });
}

/** The app's process ends while the server has yet to end the session. */
async function cutSignOutShort() {
  mocks.serverSignOut.mockImplementation(() => new Promise(() => {}));
  void accounts.signOutCurrentAccount();
  await vi.advanceTimersByTimeAsync(1000);
  expect(mocks.serverSignOut).toHaveBeenCalledOnce();
  expect(mocks.enabled).toBe(false);
  stop();
  vi.clearAllTimers();
  mocks.serverSignOut.mockReset().mockResolvedValue({});
}

const setPhone = (phone: Partial<Pick<typeof mocks, 'enabled' | 'permission'>>) =>
  Object.assign(mocks, phone);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
  mocks.enabled = true;
  mocks.permission = 'granted';
  await signIn();
  await start();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
});

it('turns reminders back on after a sign-out that was cut short, also a second time', async () => {
  await cutSignOutShort();
  await load();
  await cutSignOutShort();
  await start();
  expect(mocks.enabled).toBe(true);
  // Turned off by hand after that, they stay off.
  await push.disablePush();
  await start();
  expect(mocks.enabled).toBe(false);
});

it.each([
  ['they were off before it', async () => setPhone({ enabled: false }), async () => {}],
  ['they were turned off since', async () => {}, async () => push.disablePush()],
  [
    'Android has since refused the app notifications',
    async () => {},
    async () => setPhone({ permission: 'prompt' }),
  ],
])('leaves them off if %s', async (_, before, since) => {
  await before();
  await cutSignOutShort();
  await load();
  await since();
  await start();
  expect(mocks.enable).not.toHaveBeenCalled();
  expect(mocks.enabled).toBe(false);
});

it('leaves them off once a sign-out finishes, also when the account signs in again', async () => {
  await accounts.signOutCurrentAccount();
  expect(mocks.enabled).toBe(false);
  await signIn();
  await start();
  expect(mocks.enable).not.toHaveBeenCalled();
});

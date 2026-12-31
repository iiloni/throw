import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Account } from './auth';

const ada: Account = { user: { id: 'ada', name: 'Ada', email: 'ada@example.com' }, token: 'a' };
const bob: Account = { user: { id: 'bob', name: '', email: 'bob@example.com' }, token: 'b' };
// URL-safe base64 of three bytes, standing in for the server's key.
const KEY = 'AQID';

const mocks = vi.hoisted(() => ({
  accounts: [] as Account[],
  save: vi.fn(),
  remove: vi.fn(),
}));
vi.mock('@capacitor/core', () => ({ Capacitor: { isNativePlatform: () => false } }));
vi.mock('./compatibility', () => ({
  checkCompatibility: async () => {},
  remindersSupported: () => true,
}));
vi.mock('./auth', () => ({
  getAccounts: () => mocks.accounts,
  getSignedInUser: () => mocks.accounts[0]?.user ?? null,
  removedKey: (userId: string) => `mark:${userId}`,
}));
vi.mock('./api', () => ({
  api: {
    pushKey: async () => ({ publicKey: KEY }),
    savePushSubscription: mocks.save,
    deletePushSubscription: mocks.remove,
  },
}));

// A window the service worker opened for a tapped activity notification about a comment, as
// push.ts loads in it.
const { LAUNCHED, COMMENT } = vi.hoisted(() => {
  const taskId = '0190f2a0-0000-7000-8000-000000000001';
  const commentId = '0190f2a0-0000-7000-8000-000000000002';
  window.history.replaceState(null, '', `/?reminder=${taskId}&account=ada&comment=${commentId}`);
  return { LAUNCHED: taskId, COMMENT: commentId };
});

import {
  disablePush,
  dropPushSubscription,
  leavePush,
  stopRinging,
  syncPush,
  takeNotificationLaunch,
} from './push';

/** A browser's push manager, holding at most one subscription as a real one does. */
function browser() {
  let made = 0;
  let current: ReturnType<typeof subscription> | null = null;
  function subscription() {
    const endpoint = `https://push.example/${++made}`;
    const self = {
      endpoint,
      options: { applicationServerKey: new Uint8Array([1, 2, 3]).buffer },
      toJSON: () => ({ endpoint, keys: { p256dh: 'p', auth: 'a' } }),
      unsubscribe: vi.fn(async () => {
        // A browser has one subscription, which an old object of it drops as well.
        current = null;
        return true;
      }),
    };
    return self;
  }
  const shown: { data: { userId: string }; close: () => void }[] = [];
  const pushManager = {
    getSubscription: async () => current,
    subscribe: vi.fn(async () => {
      current = subscription();
      return current;
    }),
  };
  vi.stubGlobal('navigator', {
    ...navigator,
    serviceWorker: {
      getRegistration: async () => ({ pushManager, getNotifications: async () => shown }),
    },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
  return { pushManager, shown, endpoint: () => current?.endpoint ?? null };
}

const savedFor = () => mocks.save.mock.calls.map(([, token]) => token);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mocks.accounts = [ada, bob];
  mocks.save.mockResolvedValue({ ok: true });
  mocks.remove.mockResolvedValue({ ok: true });
});

describe('notifications for every account on the device', () => {
  it('registers the browser for each signed-in account', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    expect(endpoint()).toBe('https://push.example/1');
    expect(savedFor()).toEqual(['a', 'b']);
    // An account added while notifications are on rings without being turned on itself.
    expect(localStorage.getItem('throw-push:bob')).toBe('true');
  });

  it('keeps the subscription across launches', async () => {
    const { pushManager, endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    await syncPush();
    expect(pushManager.subscribe).toHaveBeenCalledTimes(1);
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('replaces a subscription that may still ring for someone no longer signed in', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    // Bob's session ended without the server being told to stop.
    mocks.accounts = [ada];
    mocks.save.mockClear();
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
    expect(savedFor()).toEqual(['a']);
  });

  it('replaces a subscription from before the device recorded whose it was', async () => {
    const { pushManager, endpoint } = browser();
    await pushManager.subscribe();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
  });

  it('carries on when another account cannot be saved', async () => {
    browser();
    localStorage.setItem('throw-push:ada', 'true');
    mocks.save.mockImplementation(async (_body: unknown, token: string) => {
      if (token === 'b') throw new Error('401');
      return { ok: true };
    });
    await syncPush();
    expect(savedFor()).toEqual(['a', 'b']);
    expect(localStorage.getItem('throw-push:bob')).toBeNull();
  });

  it('drops a subscription nobody signed in here turned on', async () => {
    const { pushManager, endpoint } = browser();
    await pushManager.subscribe();
    await syncPush();
    expect(endpoint()).toBeNull();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('takes one account off the subscription and leaves the rest ringing', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    await leavePush(bob, async () => true);
    expect(mocks.remove).toHaveBeenCalledWith('https://push.example/1', 'b', expect.anything());
    expect(endpoint()).toBe('https://push.example/1');
    expect(localStorage.getItem('throw-push:bob')).not.toBe('true');
    // Bob is gone from the device and from the subscription, so it need not be replaced.
    mocks.accounts = [ada];
    await syncPush();
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('stays on for the accounts that remain when the one that turned it on leaves', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    // Bob has not been saved yet, so only Ada carries the device's choice.
    await leavePush(ada, async () => true);
    mocks.accounts = [bob];
    await syncPush();
    expect(endpoint()).not.toBeNull();
    expect(savedFor()).toEqual(['b']);
  });

  it('does not save an account that signed out while the others were being saved', async () => {
    browser();
    localStorage.setItem('throw-push:ada', 'true');
    mocks.accounts = [ada, bob];
    mocks.save.mockImplementation(async () => {
      // Signed out in another tab while this launch was at work.
      mocks.accounts = [];
      return { ok: true };
    });
    await syncPush();
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });

  it('drops the subscription when the server cannot be told an account left', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    mocks.remove.mockRejectedValue(new Error('offline'));
    await leavePush(bob, async () => true);
    expect(endpoint()).toBeNull();
    // The account that stays subscribes again.
    mocks.accounts = [ada];
    await syncPush();
    expect(endpoint()).toBe('https://push.example/2');
  });

  it('signing out leaves the server first, and drops the subscription when it cannot', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    localStorage.setItem('mark:ada', 'true');
    localStorage.setItem('mark:bob', 'true');
    await stopRinging(bob);
    expect(mocks.remove).toHaveBeenCalledWith('https://push.example/1', 'b', expect.anything());
    expect(endpoint()).toBe('https://push.example/1');

    // Offline sign-out: nobody can tell the server, so the browser lets go of the endpoint.
    mocks.remove.mockRejectedValue(new Error('offline'));
    await stopRinging(ada);
    expect(endpoint()).toBeNull();
  });

  it('a sign-out with no account to leave drops the subscription', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    await stopRinging(null);
    expect(endpoint()).toBeNull();
  });
});

describe('an account that signs in again while a tab is stuck signing it out', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** Bob is leaving a browser that rings for him and Ada. */
  async function ringing() {
    const device = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    localStorage.setItem('mark:bob', 'true');
    const close = vi.fn();
    device.shown.push({ data: { userId: 'bob' }, close });
    return { ...device, close };
  }

  /** The tab sleeps while Bob signs in again elsewhere, and hears of that only once it is awake. */
  async function sleepThroughSignIn(goOn: () => void) {
    vi.setSystemTime(Date.now() + 60_000);
    // What it waited for comes once it already looks for the mark.
    await vi.advanceTimersByTimeAsync(100);
    goOn();
    await vi.advanceTimersByTimeAsync(800);
    localStorage.removeItem('mark:bob');
    await vi.advanceTimersByTimeAsync(10_000);
  }

  it('leaves the new session its notifications when it was waiting for its turn', async () => {
    const { endpoint, close } = await ringing();
    let save = () => {};
    mocks.save.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        save = resolve;
      }),
    );
    void syncPush();
    const stopped = stopRinging(bob);
    await vi.advanceTimersByTimeAsync(950);
    await sleepThroughSignIn(save);
    await stopped;
    expect(close).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('leaves the browser its subscription when it was asking the server', async () => {
    const { endpoint } = await ringing();
    let fail = () => {};
    mocks.remove.mockReturnValueOnce(
      new Promise((_, reject) => {
        fail = () => reject(new Error('offline'));
      }),
    );
    const stopped = stopRinging(bob);
    await vi.advanceTimersByTimeAsync(950);
    expect(mocks.remove).toHaveBeenCalledOnce();
    await sleepThroughSignIn(fail);
    await stopped;
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('leaves it also when the server never answered', async () => {
    const { endpoint } = await ringing();
    let answer = () => {};
    mocks.remove.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const stopped = stopRinging(bob);
    await vi.advanceTimersByTimeAsync(950);
    await sleepThroughSignIn(() => {});
    await stopped;
    expect(endpoint()).toBe('https://push.example/1');
    // The next in line can go on.
    answer();
  });

  it.each([
    ['its turn', 0],
    ['the server is told', 1],
    ['the browser drops the subscription', 2],
  ])('takes nothing more of it from right before %s', async (_, steps) => {
    const { endpoint, close } = await ringing();
    mocks.remove.mockRejectedValue(new Error('offline'));
    let left = steps;
    await leavePush(bob, async () => left-- > 0);
    expect(close).toHaveBeenCalledTimes(steps > 0 ? 1 : 0);
    expect(mocks.remove).toHaveBeenCalledTimes(steps > 1 ? 1 : 0);
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('leaves it also when another tab had taken the account off the list', async () => {
    const { endpoint, pushManager } = await ringing();
    const current = await pushManager.getSubscription();
    let find = () => {};
    vi.spyOn(pushManager, 'getSubscription').mockReturnValueOnce(
      new Promise((resolve) => {
        find = () => resolve(current);
      }),
    );
    const stopped = stopRinging(null, 'bob');
    await vi.advanceTimersByTimeAsync(100);
    await sleepThroughSignIn(find);
    await stopped;
    expect(endpoint()).toBe('https://push.example/1');
  });

  it('takes no longer over a server that never answers when no tab is stuck', async () => {
    const { endpoint } = await ringing();
    mocks.remove.mockImplementationOnce(
      () => new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
    );
    const stopped = vi.fn();
    void stopRinging(bob).then(stopped);
    await vi.advanceTimersByTimeAsync(4900);
    expect(endpoint()).toBe('https://push.example/1');
    await vi.advanceTimersByTimeAsync(200);
    expect(endpoint()).toBeNull();
    expect(stopped).toHaveBeenCalledOnce();
  });
});

describe('a subscription that another tab renews during a sign-out', () => {
  const record = () => localStorage.getItem('throw-push-owners');

  /** The browser rings for Ada and Bob, who is leaving. */
  async function ringing() {
    const device = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    return device;
  }

  /** Another tab has seen Bob leave, and renews the subscription for Ada alone. */
  async function renew() {
    mocks.accounts = [ada];
    await syncPush();
  }

  it('stays when it is renewed before the old one is dropped', async () => {
    const { endpoint } = await ringing();
    await dropPushSubscription(async () => {
      await renew();
      return true;
    }, 'bob');
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('stays also when nobody knows whose sign-out it is', async () => {
    const { endpoint } = await ringing();
    await dropPushSubscription(async () => {
      await renew();
      return true;
    });
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('keeps its record when it is made while the old one is dropped', async () => {
    const { endpoint, pushManager } = await ringing();
    const old = await pushManager.getSubscription();
    const unsubscribe = old!.unsubscribe.getMockImplementation()!;
    old!.unsubscribe.mockImplementationOnce(async () => {
      await unsubscribe();
      await renew();
      return true;
    });
    await dropPushSubscription(async () => true, 'bob');
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('keeps its record when the browser had none before', async () => {
    const { endpoint, pushManager } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    vi.spyOn(pushManager, 'getSubscription').mockImplementationOnce(async () => {
      await renew();
      return null;
    });
    await dropPushSubscription(async () => true, 'bob');
    expect(endpoint()).toBe('https://push.example/1');
    expect(record()).toContain('https://push.example/1');
  });

  it('stays when the sign-out gets its turn only after that, and the server refuses', async () => {
    const { endpoint } = await ringing();
    await renew();
    // By then the session has ended.
    mocks.remove.mockRejectedValue(new Error('401'));
    await leavePush(bob, async () => true);
    expect(endpoint()).toBe('https://push.example/2');
    expect(record()).toContain('https://push.example/2');
  });

  it('is dropped when it rings for the account that leaves too', async () => {
    const { endpoint } = await ringing();
    await dropPushSubscription(async () => {
      // Without its record, the other tab has to renew it. Bob is still listed.
      localStorage.removeItem('throw-push-owners');
      await syncPush();
      expect(endpoint()).toBe('https://push.example/2');
      return true;
    }, 'bob');
    expect(endpoint()).toBeNull();
    expect(record()).toBeNull();
  });

  it('is dropped when the device had no room to record that it rings for the account', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await renew();
    mocks.accounts = [ada, bob];
    const setItem = Storage.prototype.setItem;
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === 'throw-push-owners') throw new DOMException('', 'QuotaExceededError');
      setItem.call(this, key, value);
    });
    await syncPush();
    full.mockRestore();
    expect(savedFor()).toContain('b');
    await dropPushSubscription(async () => true, 'bob');
    expect(endpoint()).toBeNull();
  });

  it('is dropped with its record when nobody renewed it', async () => {
    const { endpoint } = await ringing();
    await dropPushSubscription(async () => true, 'bob');
    expect(endpoint()).toBeNull();
    expect(record()).toBeNull();
  });
});

describe('turning notifications off', () => {
  it('stays on when neither the server nor the browser let go', async () => {
    const { pushManager } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    mocks.remove.mockRejectedValue(new Error('offline'));
    const current = await pushManager.getSubscription();
    current!.unsubscribe.mockRejectedValue(new Error('push service unreachable'));
    await expect(disablePush()).rejects.toThrow('Could not turn notifications off.');
    expect(localStorage.getItem('throw-push:ada')).toBe('true');
    expect(localStorage.getItem('throw-push:bob')).toBe('true');
  });

  it('goes off when the browser lets go, even offline', async () => {
    const { endpoint } = browser();
    localStorage.setItem('throw-push:ada', 'true');
    await syncPush();
    mocks.remove.mockRejectedValue(new Error('offline'));
    await disablePush();
    expect(endpoint()).toBeNull();
    expect(localStorage.getItem('throw-push:ada')).toBeNull();
  });
});

describe('a window opened from a notification', () => {
  it('keeps the task it was opened for from the address it loaded with, once', () => {
    // The home page has since sent the window on to a board.
    window.history.replaceState(null, '', '/w/1/p/2?view=board');
    expect(takeNotificationLaunch()).toEqual({
      taskId: LAUNCHED,
      userId: 'ada',
      commentId: COMMENT,
    });
    expect(takeNotificationLaunch()).toBeNull();
  });
});

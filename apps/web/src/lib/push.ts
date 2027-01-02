import { Capacitor } from '@capacitor/core';
import { z } from 'zod';
import { api } from './api';
import { type Account, getAccounts, getSignedInUser } from './auth';
import { checkCompatibility, remindersSupported } from './compatibility';
import {
  NOTIFICATION_ACCOUNT_PARAM,
  NOTIFICATION_COMMENT_PARAM,
  NOTIFICATION_TASK_PARAM,
  OPEN_TASK_MESSAGE,
  WHICH_ACCOUNT_MESSAGE,
} from './notifications';
import { type GoesOn, SETTLE_MS, stillMarked } from './signOutMark';
import { createStore } from './store';

/**
 * Reminder notifications in a browser or an installed web app come by Web Push (ADR 0021), as do
 * the activity pushes an account opts into (ADR 0023): this browser subscribes with its push
 * service and gives the server the subscription, for every account signed in on it (ADR 0016).
 * The Android app rings reminders itself, with offline alarms, and takes no activity pushes.
 *
 * - `needs-install`: iOS only allows push to a web app added to the Home Screen.
 * - `unsupported`: no push in this browser, no service worker (the dev server has none).
 * - `blocked`: the user turned notifications down for the site.
 */
export type PushState = 'needs-install' | 'unsupported' | 'blocked' | 'off' | 'on';

const state = createStore<PushState | null>(null);
export const usePushState = state.use;

function readItem(key: string) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeItem(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Storage is unavailable; the subscription is checked again at the next launch.
  }
}

const enabledKey = (userId: string) => `throw-push:${userId}`;
const isEnabled = (userId: string) => readItem(enabledKey(userId)) === 'true';
/** Kept in place of `true` while an account that had notifications on signs out: off, unless
 * the sign-out is cut short (`resumePush`). */
const LEAVING = 'leaving';

/**
 * Notifications are turned on for the browser, and it then rings for every account signed in
 * on it: on for one of them is on for all, including one added later.
 */
const deviceWantsPush = () => getAccounts().some(({ user }) => isEnabled(user.id));

// Whose reminders the server may be sending to this browser's subscription: every account
// this device has registered on it and has not taken off again. One that is no longer signed
// in here left without saying so, and the subscription is replaced to be rid of it.
const OWNERS_KEY = 'throw-push-owners';
const ownersSchema = z.object({ endpoint: z.string(), users: z.array(z.string()) });

function ownersRecord() {
  try {
    return ownersSchema.safeParse(JSON.parse(readItem(OWNERS_KEY) ?? '')).data ?? null;
  } catch {
    return null;
  }
}

function owners(endpoint: string): string[] | null {
  const record = ownersRecord();
  return record?.endpoint === endpoint ? record.users : null;
}

function setOwners(endpoint: string, users: string[]) {
  const record = JSON.stringify({ endpoint, users: [...new Set(users)] });
  writeItem(OWNERS_KEY, record);
  // Storage can be full. No record is safer than an old one, which can lack someone it rings for.
  if (readItem(OWNERS_KEY) !== record) writeItem(OWNERS_KEY, null);
}

function isIos() {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isInstalled() {
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    ('standalone' in navigator && navigator.standalone === true)
  );
}

async function registration() {
  if (!('serviceWorker' in navigator)) return null;
  return (await navigator.serviceWorker.getRegistration().catch(() => undefined)) ?? null;
}

const supported = () =>
  !Capacitor.isNativePlatform() && 'PushManager' in window && 'Notification' in window;

// Keep the browser path and auth bootstrap independent of the Android bridge.
const android = () => Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
const native = async () => (await import('./nativeReminders')).nativeReminders;

async function detect(): Promise<PushState> {
  if (android()) return (await native()).state();
  if (Capacitor.isNativePlatform()) return 'unsupported';
  if (isIos() && !isInstalled()) return 'needs-install';
  if (!supported()) return 'unsupported';
  const worker = await registration();
  if (!worker) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  const subscription = await worker.pushManager.getSubscription().catch(() => null);
  return subscription && deviceWantsPush() ? 'on' : 'off';
}

export async function refreshPushState() {
  state.set(await detect());
}

const sameKey = (a: ArrayBuffer | null, b: Uint8Array) => {
  if (!a) return false;
  const bytes = new Uint8Array(a);
  return bytes.length === b.length && bytes.every((byte, index) => byte === b[index]);
};

export function decodeKey(key: string) {
  const base64 = key.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

/**
 * This browser's subscription under the server's key, made if it has none, and saved there
 * for every account signed in here. Throws if the account in use could not be saved.
 */
async function subscribe(worker: ServiceWorkerRegistration) {
  const accounts = getAccounts();
  const ids = accounts.map(({ user }) => user.id);
  const key = decodeKey((await api.pushKey()).publicKey);
  let subscription = await worker.pushManager.getSubscription();
  const known = subscription && owners(subscription.endpoint);
  // A subscription made for another key (the server's was replaced by a restore) cannot be
  // reused. Nor can one that may still ring for someone who is not signed in here any more,
  // or whose owners this device has no record of.
  if (
    subscription &&
    (!sameKey(subscription.options.applicationServerKey, key) ||
      !known ||
      known.some((id) => !ids.includes(id)))
  ) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await worker.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: key,
  });
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth)
    throw new Error('Could not set up browser notifications.');
  // Recorded before asking: a request can reach the server and still fail here.
  setOwners(endpoint, ids);
  const current = getSignedInUser()?.id;
  for (const account of accounts) {
    // Signed out, perhaps in another tab, since the loop began: saving it now would leave
    // its reminders arriving here with nobody left to take them off.
    if (!getAccounts().some(({ user }) => user.id === account.user.id)) continue;
    try {
      await api.savePushSubscription(
        { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } },
        account.token,
      );
      writeItem(enabledKey(account.user.id), 'true');
    } catch (error) {
      // Another account's session may have ended; the next launch tries it again.
      if (account.user.id === current) throw error;
    }
  }
  return subscription;
}

/**
 * One at a time: a launch's `syncPush` still giving the server the subscription must not
 * land after the `disablePush` that takes it away. Across tabs too, where Web Locks allow:
 * one tab signing an account out must not cross another tab's launch saving it.
 */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(task: () => Promise<T>): Promise<T> {
  const locked = (): Promise<T> =>
    navigator.locks ? navigator.locks.request('throw-push', task) : task();
  const run = queue.then(locked, locked);
  queue = run.catch(() => {});
  return run;
}

/** Asks for permission and subscribes. Call from a tap: browsers only ask then. */
export async function enablePush() {
  if (android()) {
    await (await native()).enable();
    return refreshPushState();
  }
  if (!supported()) throw new Error('This browser cannot receive notifications.');
  // Asked before anything is awaited: Safari only shows the prompt while the tap is live.
  const asked = Notification.requestPermission();
  return inTurn(async () => {
    const permission = await asked;
    const worker = await registration();
    if (!worker) throw new Error('This browser cannot receive notifications.');
    if (permission !== 'granted') {
      state.set(Notification.permission === 'denied' ? 'blocked' : 'off');
      return;
    }
    await subscribe(worker);
    state.set('on');
  });
}

const forgetEnabled = () => {
  for (const { user } of getAccounts()) writeItem(enabledKey(user.id), null);
};

/** Turns notifications off for the browser: every account signed in on it stops ringing here. */
export function disablePush() {
  if (android()) {
    // Also for an account whose sign-out was cut short (`resumePush`).
    forgetEnabled();
    return native()
      .then((bridge) => bridge.disable())
      .then(refreshPushState);
  }
  const accounts = getAccounts();
  const enabled = accounts.filter(({ user }) => isEnabled(user.id));
  forgetEnabled();
  return inTurn(async () => {
    const subscription = await (await registration())?.pushManager.getSubscription();
    if (subscription) {
      // The server forgets it first, while the endpoint still names it. Offline it cannot,
      // and learns from the push service instead: an unsubscribed endpoint answers "gone".
      const { endpoint } = subscription;
      const told = await Promise.allSettled(
        accounts.map(({ token }) => api.deletePushSubscription(endpoint, token)),
      );
      const dropped = await subscription.unsubscribe().catch(() => false);
      if (!dropped && told.some((result) => result.status === 'rejected')) {
        // Neither end let go, so this browser would still be sent someone's reminders, and
        // the switch must not say otherwise.
        for (const { user } of enabled) writeItem(enabledKey(user.id), 'true');
        await refreshPushState();
        throw new Error('Could not turn notifications off.');
      }
      writeItem(OWNERS_KEY, null);
    }
    await refreshPushState();
  });
}

/**
 * An account is signing out of this device: the server must stop sending this browser its
 * reminders while the session still stands (ADR 0021). Not for long, though: a connection that
 * never answers must not hold up leaving. Offline, the browser drops the subscription itself
 * and the push service refuses what is still sent; the accounts that stay subscribe again at
 * the next launch. One that another tab renewed for those stays (`unsubscribeFor`). Once
 * the sign-out no longer `goesOn`, the account has signed in again, and what is here is the new
 * session's.
 */
export function leavePush(account: Account, goesOn: GoesOn) {
  const { id } = account.user;
  const wanted = deviceWantsPush();
  // A mark left by an earlier sign-out that was cut short stays, for this account alone.
  if (wanted) writeItem(enabledKey(id), LEAVING);
  // Notifications are on for the browser: the accounts that stay keep them on, even one the
  // server has not yet been able to save.
  if (wanted) {
    for (const { user } of getAccounts()) {
      if (user.id !== id) writeItem(enabledKey(user.id), 'true');
    }
  }
  return inTurn(async () => {
    const worker = await registration();
    // Its reminders already showing would open an account that is no longer here.
    const shown = (await worker?.getNotifications?.().catch(() => [])) ?? [];
    if (!(await goesOn())) return;
    for (const notification of shown) {
      const data: unknown = notification.data;
      if (data && typeof data === 'object' && 'userId' in data && data.userId === id) {
        notification.close();
      }
    }
    const subscription = await worker?.pushManager.getSubscription();
    if (!subscription || !(await goesOn())) return;
    const told =
      remindersSupported() &&
      (await api
        .deletePushSubscription(subscription.endpoint, account.token, AbortSignal.timeout(5000))
        .then(
          () => true,
          () => false,
        ));
    if (told) {
      const users = owners(subscription.endpoint);
      if (users) {
        setOwners(
          subscription.endpoint,
          users.filter((user) => user !== id),
        );
      }
      return;
    }
    if (await goesOn()) await unsubscribeFor(id, subscription);
  });
}

/**
 * Drops the subscription for a sign-out, unless it no longer rings for the account that leaves:
 * another tab can have renewed it for those that stay since it was read, and an old
 * `PushSubscription` drops the new one too. The record of its owners tells, as asking the browser
 * again would be one more wait. Where nobody knows who leaves, any renewed one stays.
 */
async function unsubscribeFor(userId: string | undefined, subscription: PushSubscription) {
  const record = ownersRecord();
  const stays =
    record !== null &&
    (userId === undefined
      ? record.endpoint !== subscription.endpoint
      : !record.users.includes(userId));
  if (stays) return;
  await subscription.unsubscribe().catch(() => {});
  // Another tab can have made a new one meanwhile, whose record this is by now.
  if (ownersRecord()?.endpoint === record?.endpoint) writeItem(OWNERS_KEY, null);
}

/**
 * The browser stops taking anyone's pushes: for a sign-out that knows no account to leave, or whose
 * account could not be taken off in time. It does not wait for its turn, which a stuck tab can have.
 */
export async function dropPushSubscription(goesOn: GoesOn, userId?: string) {
  const subscription = await (await registration())?.pushManager.getSubscription();
  // Without one, a record still here rings for nobody, or is that of one made just now.
  if (subscription && (await goesOn())) await unsubscribeFor(userId, subscription);
}

/**
 * Stops this browser ringing for an account that is signing out, within five seconds; if the
 * server cannot be told in time, the browser drops its subscription altogether, unless another tab
 * renewed it for the accounts that stay (`unsubscribeFor`). `userId` is whose
 * sign-out it is, also if the account is no longer listed.
 */
export async function stopRinging(account: Account | null, userId = account?.user.id) {
  if (android()) {
    const bridge = await native();
    // Clearing turns them off for the phone. A mark left by an earlier sign-out that was cut short
    // stays.
    if (account && (await bridge.state().catch(() => null)) === 'on')
      writeItem(enabledKey(account.user.id), LEAVING);
    return bridge.clear(account?.user.id);
  }
  if (!supported()) return;
  // Nobody is known to sign in again without a user.
  const goesOn = userId === undefined ? async () => true : stillMarked(userId);
  if (!account) {
    await dropPushSubscription(goesOn, userId).catch(() => undefined);
    return;
  }
  // Often enough that only a tab that slept has to wait before a step.
  const looks = setInterval(goesOn, SETTLE_MS);
  const left = await Promise.race([
    leavePush(account, goesOn).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
  ]);
  clearInterval(looks);
  if (!left) await dropPushSubscription(goesOn, userId).catch(() => undefined);
}

/**
 * Run at launch: a browser with notifications on gives the server its subscription again,
 * for every account signed in on it. Browsers replace subscriptions (iOS drops them now and
 * then), a restored server backup may not hold this one, and an account may have been added.
 */
export function syncPush() {
  if (!supported()) return refreshPushState();
  return inTurn(async () => {
    try {
      const worker = await registration();
      if (worker && Notification.permission === 'granted' && deviceWantsPush()) {
        await checkCompatibility();
        if (remindersSupported()) await subscribe(worker);
      } else if (worker) {
        // A subscription nobody here turned on was left by whoever used the browser before,
        // whose session ended without a sign-out. Dropped, so their reminders stop arriving.
        await (await worker.pushManager.getSubscription())?.unsubscribe();
        writeItem(OWNERS_KEY, null);
      }
    } catch {
      // Offline; the next launch tries again.
    }
    await refreshPushState();
  });
}

/**
 * The account's sign-out was cut short, so it is still here: notifications go back on if they
 * were on before it, and stay off if they have been turned off since.
 */
export async function resumePush(userId: string) {
  if (readItem(enabledKey(userId)) !== LEAVING) return;
  if (android()) {
    try {
      await (await native()).resume();
      writeItem(enabledKey(userId), null);
      await refreshPushState();
    } catch (error) {
      console.error('Could not turn Android reminders back on', error);
    }
    return;
  }
  writeItem(enabledKey(userId), 'true');
  await syncPush();
}

export async function sendTestPush() {
  if (android()) {
    return (await native()).test();
  }
  const subscription = await (await registration())?.pushManager.getSubscription();
  if (!subscription) throw new Error('Notifications are not on for this browser.');
  const { sent } = await api.testPush(subscription.endpoint);
  if (sent === 0) throw new Error('Could not deliver the test notification.');
}

const openTaskSchema = z.object({
  type: z.literal(OPEN_TASK_MESSAGE),
  taskId: z.string(),
  userId: z.string().nullable().optional(),
  commentId: z.uuid().nullable().optional(),
});

export type OpenNotification = (taskId: string, userId?: string, commentId?: string) => void;

/**
 * A notification that was tapped asks the open app to show its task, and the comment an activity
 * notification is about. It says whose task it is, since the app may be showing another account's.
 */
export function onNotificationOpen(open: OpenNotification) {
  if (android()) {
    const listening = native().then((bridge) => bridge.onOpen(open));
    return () => void listening.then((stop) => stop());
  }
  if (!('serviceWorker' in navigator)) return () => {};
  const listener = (event: MessageEvent) => {
    const data: unknown = event.data;
    // The service worker is looking for the tab that shows a reminder's account.
    if (data && typeof data === 'object' && 'type' in data && data.type === WHICH_ACCOUNT_MESSAGE) {
      event.ports[0]?.postMessage(getSignedInUser()?.id ?? null);
      return;
    }
    const message = openTaskSchema.safeParse(data);
    if (message.success) {
      const { taskId, userId, commentId } = message.data;
      open(taskId, userId ?? undefined, commentId ?? undefined);
    }
  };
  navigator.serviceWorker.addEventListener('message', listener);
  return () => navigator.serviceWorker.removeEventListener('message', listener);
}

/**
 * The task a notification opened this window for, read once from its address: a tap with no
 * window of the app open starts it with `?reminder=<task>&account=<user>`, and `&comment=<id>`
 * for an activity notification about a comment.
 */
function readLaunch(): { taskId: string; userId?: string; commentId?: string } | null {
  const params = new URLSearchParams(window.location.search);
  const taskId = params.get(NOTIFICATION_TASK_PARAM);
  if (!taskId || !z.uuid().safeParse(taskId).success) return null;
  const commentId = params.get(NOTIFICATION_COMMENT_PARAM);
  return {
    taskId,
    userId: params.get(NOTIFICATION_ACCOUNT_PARAM) ?? undefined,
    commentId: commentId && z.uuid().safeParse(commentId).success ? commentId : undefined,
  };
}

// Read as the app loads: the home page sends `/` on to the remembered board, taking the
// address's query with it, before the shell's effects run.
let launch = readLaunch();

export function takeNotificationLaunch() {
  const taken = launch;
  launch = null;
  return taken;
}

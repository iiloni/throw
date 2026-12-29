import { Capacitor } from '@capacitor/core';
import { waitingFileIds } from './attachmentStore';
import {
  type Account,
  accountPath,
  activateAccount,
  authClient,
  clearAuthToken,
  followAccountNumber,
  forgetAccount,
  getAccounts,
  getAuthToken,
  getSignedInUser,
  pageAccountGone,
  removedKey,
  SWITCHED_KEY,
  takeExpiredUser,
  withAccountStorage,
} from './auth';
import { clearCommentDrafts } from './commentDrafts';
import { clearDescriptionDrafts } from './descriptionDrafts';
import { forgetHeldRemovals, heldRemovalIds } from './heldRemovals';
import { deleteLocalDatabase, deleteOutbox, isInUse, queuedWriteIds } from './localStore';
import { loadPage, reloadPage } from './pageLoad';
import { resumePush, stopRinging } from './push';
import { getServerUrl } from './serverUrl';
import { clearIncomingShares, unattachedFileIds } from './shareInbox';
import {
  callOffSignOut,
  countHeld,
  dropLeftMark,
  isHeld,
  isLeaving,
  markLeaving,
  markOf,
  SETTLE_MS,
  stillMarked,
  type Unsent,
  withLock,
} from './signOutMark';
import { getOwnPendingWriteIds, isSettledWrite } from './syncStatus';
import { isUpdateReloadBlocked, watchUpdateReloadBlocked } from './useUpdateReloadBlocked';

/**
 * Several accounts can be signed in on one device (ADR 0016). A tab shows one of them: its
 * tasks are the ones open and its outbox the one sending, and tabs can show different
 * accounts side by side. An account open in no tab keeps its session and its copy of its
 * data until it is switched to.
 */

// A second tap while the phone clears its alarms must not load another account.
let switching = false;

/** Changes the account this tab shows and loads `path` as it. A full load, so the collections
 * open that account's data. */
export async function switchAccount(userId: string, path = '/') {
  const previous = getSignedInUser()?.id;
  if (switching || userId === previous || !getAccounts().some(({ user }) => user.id === userId))
    return;
  switching = true;
  try {
    if (previous && Capacitor.isNativePlatform()) {
      const { nativeReminders } = await import('./nativeReminders');
      // Best-effort: the bridge failing must never keep the previous account on screen.
      await nativeReminders.clear(previous, true).catch((error: unknown) => {
        console.error('Could not clear Android reminders', error);
      });
    }
    if (!activateAccount(userId)) return;
    sessionStorage.setItem(SWITCHED_KEY, 'true');
    const target = new URL(accountPath(userId, path), window.location.href);
    // The phone's addresses carry no number, and a change of fragment alone loads nothing.
    if (target.pathname + target.search === window.location.pathname + window.location.search) {
      window.history.replaceState(window.history.state, '', target);
      reloadPage();
    } else loadPage(target);
  } finally {
    switching = false;
  }
}

// Who this page was loaded for, still known after the account has been signed out.
const pageUser = getSignedInUser();

const isListed = (userId: string) => getAccounts().some(({ user }) => user.id === userId);

const after = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Held by the tab that is signing the account out, so the browser lets go of it with the tab. */
const signOutLock = (userId: string) => `${removedKey(userId)}:running`;

/** For an account still here after its sign-out ended: it can write, send and ring again. */
function stay(userId: string) {
  callOffSignOut(userId);
  // Not awaited: neither a page load nor a new sign-out has to wait for the push service.
  void resumePush(userId);
}

/**
 * Has `leave` sign the account out. From here on no tab saves or sends a change for it. One that is
 * still here afterwards stays.
 *
 * Its user agreed to lose `agreed` changes, or any number if that is null. They are counted again
 * once no tab can save more. If there are more by then, nothing happens and it returns how many.
 */
function whileSigningOut(userId: string, agreed: number | null, leave: () => Promise<void>) {
  const run = async (): Promise<Unsent | null> => {
    // Another tab may be at it where there are no locks to wait for that, or has done it.
    const isGoing = !isListed(userId) || (!navigator.locks && isLeaving(userId));
    if (agreed === null || isGoing) markLeaving(userId);
    else {
      // A sign-in waits for it, or this could take the new session for the one it was asked about.
      const unsent = await withAccountStorage(userId, () =>
        countHeld(userId, agreed, () => unsyncedChanges({ user: { id: userId } })),
      );
      if (unsent) return unsent;
    }
    try {
      await leave();
    } finally {
      if (isListed(userId)) stay(userId);
    }
    return null;
  };
  return withLock(signOutLock(userId), run);
}

/** Without Web Locks nothing says that a sign-out has ended, so it gets the time one can take. */
const SIGN_OUT_LIMIT_MS = 30_000;

let resolving = false;

/**
 * Lets this page's account write again after a sign-out that its tab did not live to finish, or not
 * to count the changes for. It is dropped rather than finished: nobody is there to be asked about
 * changes the server does not have, and what is left can be signed out again.
 */
async function resolveInterruptedSignOut() {
  const userId = pageUser?.id;
  if (resolving || !userId || !isHeld(userId)) return;
  resolving = true;
  try {
    // Waits for the tab that is signing it out to finish or close.
    if (navigator.locks)
      await navigator.locks.request(signOutLock(userId), async () => {
        // That tab let go of it.
        if (!isHeld(userId)) return;
        // Its last changes to local storage can arrive after its lock does, and the mark of a
        // sign-out that it finished has to stay.
        await after(SETTLE_MS);
        if (isListed(userId)) stay(userId);
      });
    else
      for (let mark = markOf(userId); mark !== null && isListed(userId); mark = markOf(userId)) {
        await after(SIGN_OUT_LIMIT_MS);
        // Not that of a count which began since.
        if (!isListed(userId) || markOf(userId) !== mark) continue;
        dropLeftMark(userId, mark);
        void resumePush(userId);
      }
  } catch {
    // The page is going away; the next one to load tries again.
  } finally {
    resolving = false;
  }
}

/**
 * Leaves an account that was signed out in another tab. This page holds its data and outbox,
 * so it loads again as another account, or at sign-in, once it holds no open draft the load
 * would drop. A switch in another tab changes nothing here; a reorder there changes only the
 * number in this page's address.
 *
 * If the account signs in again before this page could leave, the page loads again then: what it
 * shows, and had yet to send, was deleted with the old session.
 */
export function followAccountChanges() {
  let stopWaiting: (() => void) | null = null;
  let leaving = false;
  /** Whether the account has left since this page loaded, also if it is back. */
  let wasGone = false;
  /** What the last draft became may still be on its way to the device. */
  const reloadOnceStored = async () => {
    try {
      const { waitForPendingWritesStored } = await import('./collections');
      await waitForPendingWritesStored();
    } catch {
      // Not stored in ten seconds. The page goes on trying, and so does this.
      return void setTimeout(again, 1000);
    }
    // Another draft can be open by now, or the account can have left again.
    if (isUpdateReloadBlocked() || pageAccountGone()) again();
    else reloadPage();
  };
  const again = () => {
    leaving = false;
    follow();
  };
  const follow = () => {
    wasGone ||= pageAccountGone();
    if (leaving || !wasGone) return;
    if (isUpdateReloadBlocked()) {
      stopWaiting ??= watchUpdateReloadBlocked(follow);
      return;
    }
    leaving = true;
    if (!pageAccountGone()) {
      void reloadOnceStored();
      return;
    }
    const user = pageUser;
    const goesOn = stillMarked(user?.id ?? '');
    const isGone = async () => (await goesOn()) && pageAccountGone();
    // The tab that signed it out could not delete a database this one had open.
    const cleared = user
      ? Promise.resolve(
          withAccountStorage(user.id, async () => {
            const { clearLocalData } = await import('./collections');
            if (await isGone()) await clearLocalData(isGone);
          }),
        ).catch(() => {})
      : Promise.resolve();
    // Not a reload: the address names this account, and maybe a task the next does not have.
    void cleared.then(() => loadPage('/'));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== localStorage) return;
    followAccountNumber();
    follow();
    void resolveInterruptedSignOut();
  };
  window.addEventListener('storage', onStorage);
  void resolveInterruptedSignOut();
  return () => {
    window.removeEventListener('storage', onStorage);
    stopWaiting?.();
  };
}

/** Whether this page load is the one a switch asked for. True once. */
export function arrivedBySwitching() {
  const switched = sessionStorage.getItem(SWITCHED_KEY) === 'true';
  sessionStorage.removeItem(SWITCHED_KEY);
  return switched;
}

/**
 * How many of an account's changes and files on this device have not reached the server. Rejects when
 * that cannot be read: signing out deletes them, so not knowing is a reason to ask.
 */
export async function unsyncedChanges({ user }: { user: { id: string } }) {
  const [queued, waiting, shared] = await Promise.all([
    queuedWriteIds(user.id),
    waitingFileIds(user.id),
    unattachedFileIds(user.id),
  ]);
  // A removal that can still be undone has not been queued yet.
  const files = new Set([...waiting, ...shared, ...heldRemovalIds(user.id)]).size;
  if (user.id !== getSignedInUser()?.id) return queued.length + files;
  // Another tab may keep this account's outbox and have queued more since this page loaded, or
  // have sent what this page still counts. This page's own writes may not be stored yet.
  const writes = new Set([
    ...queued.filter((id) => !isSettledWrite(id)),
    ...getOwnPendingWriteIds(),
  ]);
  return writes.size + files;
}

/**
 * What the device remembered for one account outside its database: drafts, dismissed notices
 * and where it last was. A later sign-in starts as on a new device.
 */
function forgetAccountPreferences(userId: string) {
  clearCommentDrafts(userId);
  clearDescriptionDrafts(userId);
  forgetHeldRemovals(userId);
  localStorage.removeItem(`throw-navigation-${userId}`);
  for (const key of [
    `throw-push:${userId}`,
    `throw-reminder-times:${userId}`,
    `throw-reminder-times:${userId}:unsent`,
    `throw-snooze:${userId}`,
    `throw-snooze:${userId}:unsent`,
    `throw-time-zone:${userId}`,
    `throw-reminder-zone:${userId}`,
    `throw-notification-settings:${getServerUrl()}:${userId}`,
  ])
    localStorage.removeItem(key);
  const refusals = `throw-refusals:${getServerUrl()}:${userId}:`;
  for (const name of Object.keys(localStorage)) {
    if (name.startsWith(refusals)) localStorage.removeItem(name);
  }
}

/**
 * How long to wait before trying again to delete a database that is in use. The browser lets go of
 * a closed tab's files a moment after the tab is gone: within 130 ms when it was measured.
 */
const TRY_AGAIN_MS = [100, 400, 1500];

/**
 * Deletes what sign-outs left on the device: a database that another tab had open, where that
 * tab was closed before it could delete it as it left. Run as the app starts, signed in or not,
 * since a signed-out account is no longer listed for anyone to try again.
 */
export async function finishSignOuts() {
  const [before = '', after = ''] = removedKey('\n').split('\n');
  let userIds = Object.keys(localStorage)
    .filter((key) => key.startsWith(before) && key.endsWith(after))
    .map((key) => key.slice(before.length, key.length - after.length))
    // Another server's, in a development app that has been built for both.
    .filter((userId) => !userId.includes(':'));
  for (const wait of [...TRY_AGAIN_MS, null]) {
    const inUse: string[] = [];
    for (const userId of userIds) {
      const goesOn = stillMarked(userId);
      // One still listed was cut short (`resolveInterruptedSignOut`), or signed in again.
      const isGone = async () => (await goesOn()) && !isListed(userId);
      try {
        // Not held between tries, or signing in would wait for them.
        await withAccountStorage(userId, async () => {
          if (!(await isGone())) return;
          // First, as the database may still not let go.
          deleteOutbox(userId);
          await deleteLocalDatabase(userId, isGone);
          if (await isGone()) await clearIncomingShares(userId);
          if (await isGone()) localStorage.removeItem(removedKey(userId));
        });
      } catch (error) {
        if (wait !== null && isInUse(error)) inUse.push(userId);
        else leftBehind(error);
      }
    }
    if (wait === null || inUse.length === 0) return;
    userIds = inUse;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/**
 * A tab that has the account's database open deletes it as it leaves (`followAccountChanges`),
 * or else the next start of the app does (`finishSignOuts`).
 */
function leftBehind(error: unknown) {
  console.warn("Some of a signed-out account's data is still on this device.", error);
}

/** How long signing out waits for the server in all: for its reminders, then its session. */
const SERVER_WAIT_MS = 5000;

/**
 * Ends an account's session on the server, as far as it answers in time. Offline, the server
 * keeps the session until it expires; the device forgets it either way. `endSession` is asked
 * even with no time left, and has to outlive the page.
 */
async function leaveServer(
  account: Account | null,
  userId: string | undefined,
  endSession: () => Promise<unknown>,
) {
  const timeUp = after(SERVER_WAIT_MS);
  // While the session still stands, so the server stops sending this browser its reminders
  // (ADR 0021). The accounts that stay keep ringing. A server that does not answer takes up all
  // the time, and the browser then needs a moment to drop its subscription instead.
  const quiet = stopRinging(account, userId).catch((error: unknown) => {
    console.error('Could not stop reminders for the account', error);
  });
  await Promise.race([quiet, after(SERVER_WAIT_MS + 1000)]);
  await Promise.race([endSession().catch(() => undefined), timeUp]);
}

/**
 * Signs an account out of this device and deletes its data here, unless it has more unsent changes
 * by now than the `agreed` ones that its user was told of. Then it stays as it was, its user has to
 * be asked again, and this resolves with how many there are. Null agrees to any number.
 */
export async function signOutAccount(
  account: Account,
  agreed: number | null = null,
): Promise<Unsent | null> {
  if (account.user.id === getSignedInUser()?.id) return signOutCurrentAccount(agreed);
  const { id } = account.user;
  let inUse = false;
  const unsent = await whileSigningOut(id, agreed, async () => {
    const goesOn = stillMarked(id);
    await leaveServer(account, id, () =>
      fetch(`${getServerUrl()}/api/auth/sign-out`, {
        method: 'POST',
        // The browser's own cookie is another account's session.
        credentials: 'omit',
        headers: { Authorization: `Bearer ${account.token}`, 'Content-Type': 'application/json' },
        body: '{}',
        keepalive: true,
      }),
    );
    await withAccountStorage(id, async () => {
      // A fresh sign-in can finish while the old session is being revoked remotely.
      if (!(await goesOn())) return;
      // First, or a new session would find what its user agreed to lose, and send it.
      deleteOutbox(id);
      await deleteLocalDatabase(id, goesOn).catch((error: unknown) => {
        inUse = isInUse(error);
        leftBehind(error);
      });
      if (await goesOn()) await clearIncomingShares(id).catch(leftBehind);
      if (!(await goesOn())) return;
      forgetAccountPreferences(id);
      forgetAccount(id);
      takeExpiredUser();
    });
  });
  // This page stays, so no start follows to do it.
  if (inUse) void finishSignOuts();
  return unsent;
}

/**
 * Signs out the account in use, then carries on as another if one is signed in. `agreed` is as for
 * `signOutAccount`.
 */
export async function signOutCurrentAccount(agreed: number | null = null): Promise<Unsent | null> {
  const user = getSignedInUser();
  // Read now: by the time a late request is sent, this device can have forgotten it.
  const token = getAuthToken() ?? '';
  const leave = async () => {
    // Nobody is known to sign in again without a user.
    const goesOn = user ? stillMarked(user.id) : async () => true;
    const account = getAccounts().find(({ user: { id } }) => id === user?.id) ?? null;
    await leaveServer(account, user?.id, () =>
      authClient.signOut({ fetchOptions: { auth: { type: 'Bearer', token }, keepalive: true } }),
    );
    const clean = async () => {
      const { clearLocalData } = await import('./collections');
      if (!(await goesOn())) return;
      await clearLocalData(goesOn).catch(leftBehind);
      if (user && (await goesOn()))
        await clearIncomingShares(user.id, { unclaimed: true }).catch(leftBehind);
      // The last time it is asked: the rest happens at once.
      if (!(await goesOn())) return;
      if (user) forgetAccountPreferences(user.id);
      // What is shared from here on is for whoever signs in next.
      takeExpiredUser();
      clearAuthToken();
    };
    if (user) await withAccountStorage(user.id, clean);
    else await clean();
  };
  const unsent = user ? await whileSigningOut(user.id, agreed, leave) : await leave();
  if (unsent) return unsent;
  const next = getAccounts()[0];
  if (next) activateAccount(next.user.id);
  // A full load drops this user's synced data from memory.
  loadPage(next ? accountPath(next.user.id) : '/login');
  return null;
}

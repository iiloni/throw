// `auth.ts` imports this file too. Neither may use the other while it loads.
import { removedKey } from './auth';
import { createStore } from './store';
import { holdUpdateReload } from './useUpdateReloadBlocked';

/**
 * How the tabs of a device know that an account is signing out: a mark in local storage, under
 * `removedKey`. This one stays until the account signs in again or what it left here is gone. Any
 * other holds the account's changes only while they are counted, and nobody has agreed to lose those
 * yet.
 */
const LEAVING = 'true';

const ownListeners = new Set<() => void>();

const readMark = (userId: string) => localStorage.getItem(removedKey(userId));

/** Whether the account is signing out, as its user confirmed. */
export const isLeaving = (userId: string) => readMark(userId) === LEAVING;

/** Whether no tab may save or send a change for the account now: it is leaving, or being counted. */
export const isHeld = (userId: string) => readMark(userId) !== null;

function setMark(userId: string, mark: string | null) {
  if (mark === null) localStorage.removeItem(removedKey(userId));
  else localStorage.setItem(removedKey(userId), mark);
  // The browser tells only the other tabs.
  for (const listener of [...ownListeners]) listener();
}

/** From here on no tab saves or sends a change for the account. */
export const markLeaving = (userId: string) => setMark(userId, LEAVING);

/** The account stays after all: its tabs save and send again, at once. */
export const callOffSignOut = (userId: string) => setMark(userId, null);

/** How long another tab's last changes to local storage can take to arrive here. */
export const SETTLE_MS = 1000;
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, SETTLE_MS));

/** Longer than anything takes that holds one of an account's locks, unless its tab is stuck. */
const LOCK_LIMIT_MS = 20_000;

/**
 * Runs `work` with the lock `name`. A tab that has it for too long is stuck, and loses it. If it goes on
 * after all, its own work does too, without the lock: so look before each step (`stillMarked`).
 */
export async function withLock<T>(name: string, work: () => Promise<T> | T): Promise<T> {
  const { locks } = navigator;
  if (!locks) return work();
  let working: Promise<T> | undefined;
  const begin = () => {
    working = (async () => work())();
    return working;
  };
  const signal = AbortSignal.timeout(LOCK_LIMIT_MS);
  await locks.request(name, { signal }, begin).catch((error: unknown) => {
    // Once it has begun, the browser rejects when another tab takes the lock from this one.
    if (!working && !signal.aborted) throw error;
  });
  if (!working)
    await locks.request(name, { steal: true }, begin).catch((error: unknown) => {
      if (!working) throw error;
    });
  return working as unknown as Promise<T>;
}

/**
 * Whether a sign-out may delete more. Not once the account has signed in again, which takes its mark
 * away: what is on the device by then may be the new session's. Ask before each step.
 */
export type GoesOn = () => Promise<boolean>;

/**
 * Lets in what other tabs did while this one was asleep. A timer that is overdue as a tab wakes can run
 * before it hears of that. No timer holds up an answer from the browser, which came after it whenever
 * this was measured in Chromium. No standard promises that order. Nobody holds this lock alone, so it is
 * free at once.
 */
const hearOthers = async (userId: string) => {
  const name = `${removedKey(userId)}:hear`;
  await navigator.locks?.request(name, { mode: 'shared' }, () => {}).catch(() => {});
};

/** How often to wait at most: the browser can be late with every timer of a tab that is hidden. */
const MOST_SETTLES = 3;

/** `GoesOn` for work that begins now, for as long as the account has `mark`. */
export function stillMarked(userId: string, mark = LEAVING): GoesOn {
  let looked = Date.now();
  // Shared, as steps that run side by side can ask at once.
  let settling: Promise<void> | null = null;
  return async () => {
    // This tab may have been asleep since, or in here, and not have heard yet of what others did.
    for (let waits = 0; waits < MOST_SETTLES; waits += 1) {
      if (!settling && Date.now() - looked <= 2 * SETTLE_MS) break;
      const from = Date.now();
      settling ??= settle().then(() => {
        looked = from;
        settling = null;
      });
      await settling;
    }
    // A new session is stored that long after the mark is gone, so there can be one by now. The last wait
    // may have been late too, and the tab may only just have woken up.
    if (Date.now() - looked > SETTLE_MS) await hearOthers(userId);
    looked = Date.now();
    return readMark(userId) === mark;
  };
}

const finishingSignOut = createStore(false);
/** Whether a sign-in on this page waits for a sign-out of the same account. */
export const useFinishingSignOut = finishingSignOut.use;

/**
 * Has `store` keep a new session once no tab deletes the account's data (`withAccountStorage`), or
 * has taken too long to. Such a tab, and one that has yet to begin, sees that the mark is gone before
 * there is anything of the new session to delete.
 */
export async function storeSession(userId: string, store: () => Promise<void>) {
  const { locks } = navigator;
  const name = removedKey(userId);
  const storeAtOnce = async (isFree: boolean) => {
    if (!isFree || isHeld(userId)) return false;
    await store();
    return true;
  };
  const isStored = locks
    ? await locks.request(name, { ifAvailable: true }, (lock) => storeAtOnce(lock !== null))
    : await storeAtOnce(true);
  if (isStored) return;
  // The server has made a session that is not stored yet, which an update must not lose.
  const allowReload = holdUpdateReload();
  finishingSignOut.set(true);
  try {
    await withLock(name, async () => {
      setMark(userId, null);
      await settle();
      // `store` reads the device's accounts, which others may have changed while this tab was asleep.
      await hearOthers(userId);
      await store();
    });
  } finally {
    finishingSignOut.set(false);
    allowReload();
  }
}

/** Held, shared with the others, by each tab that may save a change for the account. */
const savingLock = (userId: string) => `${removedKey(userId)}:saving`;

const saves = new Set<Promise<unknown>>();

/**
 * Has a sign-out wait for what this page saves outside the outbox before it counts the changes, as
 * until then nothing says that they are there.
 */
export function noteSaving<T>(saving: Promise<T>) {
  saves.add(saving);
  const done = () => void saves.delete(saving);
  saving.then(done, done);
  return saving;
}

/**
 * Lets a sign-out know when this page can save no more changes for the account: it has heard of the
 * mark, and `settled` those it was saving. For as long as the page is open.
 */
export async function tellWhenHeld(userId: string, settled: () => Promise<void>) {
  const { locks } = navigator;
  if (!locks) return;
  for (;;) {
    await untilSignOutMark(() => !isHeld(userId));
    await locks.request(savingLock(userId), { mode: 'shared' }, async () => {
      await untilSignOutMark(() => isHeld(userId));
      await settled();
      await Promise.allSettled(saves);
    });
  }
}

/** How long the device may take to say how many changes wait. Nothing is saved or sent meanwhile. */
export const COUNT_LIMIT_MS = 5000;

/** Why an account was not signed out: how many unsent changes it has now, or null if unknown. */
export type Unsent = { pending: number | null };

/** When this tab last let go of an account whose changes it had counted, by the account's user. */
const letGoAt = new Map<string, number>();

/**
 * Holds the account's changes in every tab while `count` counts them, then has it leave if there are
 * no more than its user `agreed` to lose. Otherwise all go on, and it returns how many there are.
 */
export async function countHeld(
  userId: string,
  agreed: number,
  count: () => Promise<number>,
): Promise<Unsent | null> {
  let leaves = false;
  // Never the same twice, for others to tell one that was left behind from the next.
  const mark = `counting ${Date.now()}`;
  setMark(userId, mark);
  const goesOn = stillMarked(userId, mark);
  try {
    // A tab that has yet to hear that the last count is over does not say that it may save again.
    const wait = (letGoAt.get(userId) ?? Number.NEGATIVE_INFINITY) + SETTLE_MS - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    // A tab that does not answer in that time, as one the browser has frozen, has the mark by then.
    await navigator.locks
      ?.request(savingLock(userId), { signal: AbortSignal.timeout(SETTLE_MS) }, () => {})
      .catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(resolve, COUNT_LIMIT_MS, null);
    });
    const pending = await Promise.race([count().catch(() => null), late]);
    clearTimeout(timer);
    // The account has signed in again meanwhile. Nobody agreed to lose anything of that session.
    if (!(await goesOn())) return { pending: null };
    leaves = pending !== null && pending <= agreed;
    return leaves ? null : { pending };
  } finally {
    if (readMark(userId) === mark) setMark(userId, leaves ? LEAVING : null);
    if (!leaves) letGoAt.set(userId, performance.now());
  }
}

/** The mark that an account has now, for `dropLeftMark` if its tab closes. Null when it has none. */
export const markOf = readMark;

/** Lets an account go on that a closed tab was signing out, or counting the changes of. */
export function dropLeftMark(userId: string, mark: string) {
  if (readMark(userId) === mark) setMark(userId, null);
}

/** Calls `listener` when a mark may have changed, in this tab or another. */
export function onSignOutMark(listener: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage) listener();
  };
  window.addEventListener('storage', onStorage);
  ownListeners.add(listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    ownListeners.delete(listener);
  };
}

/** Calls `listener` when the mark of one account has changed, in this tab or another. */
export function onMarkChange(userId: string, listener: () => void) {
  let last = readMark(userId);
  return onSignOutMark(() => {
    const mark = readMark(userId);
    if (mark === last) return;
    last = mark;
    listener();
  });
}

/** Settles once `test`, which reads the marks, is true. */
export function untilSignOutMark(test: () => boolean) {
  return new Promise<void>((resolve) => {
    const stop = onSignOutMark(check);
    function check() {
      if (!test()) return;
      stop();
      resolve();
    }
    check();
  });
}

/** A change was about to leave, and may not now. It has not been sent, and has not failed. */
export class ChangeHeldError extends Error {}

let mayNotSend = () => false;

/** Has `refuseHeld` throw for as long as this is true. */
export function holdChangesWhile(isHeldNow: () => boolean) {
  mayNotSend = isHeldNow;
}

/** For right before a change leaves: what comes before its request can take ten seconds. */
export function refuseHeld() {
  if (mayNotSend()) throw new ChangeHeldError();
}

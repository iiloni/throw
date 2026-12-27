import { removedKey } from './auth';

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

/** Held, shared with the others, by each tab that may save a change for the account. */
const savingLock = (userId: string) => `${removedKey(userId)}:saving`;

/** How long another tab's last changes to local storage can take to arrive here. */
export const SETTLE_MS = 1000;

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
  setMark(userId, `counting ${Date.now()}`);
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
    leaves = pending !== null && pending <= agreed;
    return leaves ? null : { pending };
  } finally {
    setMark(userId, leaves ? LEAVING : null);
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

import { Capacitor } from '@capacitor/core';
import { getSignedInUser } from './auth';
import { waitForPendingWritesStored } from './collections';
import { onShareArrived } from './shareClaims';
import { plainDescription, type ShareDraft, shareDraft } from './shareDraft';
import {
  claimIncomingShare,
  finishIncomingShare,
  getIncomingShare,
  pendingIncomingShares,
} from './shareInbox';
import { startupPhases } from './startupPhases';
import { createStore } from './store';
import { getTask, insertTask, type NewTask } from './tasks';

/**
 * The account's shares (ADR 0026): which ones wait for the capture window, and what saving or
 * canceling one does. Nothing becomes a task until the person saves it.
 */

/** The shares for the capture window to show, one after the other. */
export const waitingShares = createStore<readonly ShareDraft[]>([]);

/** How long to wait for a share that another tab may be showing. A reload lets go of its own late. */
const HOLD_WAIT_MS = 1000;

/** How long an unclaimed share is left to the page that the service worker opened for it. */
const CLAIM_WAIT_MS = 30_000;

const TASKS_WAIT_MS = 3000;

/** Shares this page has taken in hand, with how to let another tab show them. */
const held = new Map<string, () => void>();

/** Takes a share for this tab, or returns null if another one is showing it. */
function hold(id: string): Promise<(() => void) | null> {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve) => {
    navigator.locks
      .request(
        `throw-share:${id}`,
        { signal: AbortSignal.timeout(HOLD_WAIT_MS) },
        () => new Promise<void>((release) => resolve(release)),
      )
      .catch(() => resolve(null));
  });
}

function letGo(id: string) {
  held.get(id)?.();
  held.delete(id);
}

/** The device's own tasks are in, or it has nowhere to keep them. */
const tasksRead = () =>
  Promise.race([
    startupPhases.whenReady(['tasks']),
    new Promise<void>((resolve) => setTimeout(resolve, TASKS_WAIT_MS)),
  ]);

const arrivedAt = (id: string) => Number.parseInt(id.replaceAll('-', '').slice(0, 12), 16);

async function show(id: string, userId: string) {
  if (held.has(id)) return;
  held.set(id, () => {});
  const release = await hold(id);
  if (!release) {
    held.delete(id);
    return;
  }
  held.set(id, release);
  try {
    const share = await getIncomingShare(id);
    if (!share || share.complete || share.userId !== userId) return letGo(id);
    // Saved before, by an app that was closed before it could note that.
    await tasksRead();
    if (getTask(id)) {
      await finishIncomingShare(id, userId, false);
      return letGo(id);
    }
    waitingShares.set([...waitingShares.get(), shareDraft(share)]);
  } catch (error) {
    letGo(id);
    throw error;
  }
}

/** Shows the account's shares as they arrive, and those that still wait. Returns how to stop. */
export function watchIncomingShares() {
  const userId = getSignedInUser()?.id;
  if (!userId) return () => {};
  const report = (error: unknown) => console.error('Could not open a share', error);
  const stop = onShareArrived((id) => void show(id, userId).catch(report));
  const open = async () => {
    for (const share of await pendingIncomingShares()) {
      // Another tab, maybe of another account, is about to open for a share that has just come.
      const isLeft =
        Capacitor.isNativePlatform() || Date.now() - arrivedAt(share.id) > CLAIM_WAIT_MS;
      if (!share.userId && isLeft) await claimIncomingShare(share.id, userId);
      // Which only shows it if it is this account's.
      if (share.userId || isLeft) await show(share.id, userId);
    }
  };
  if (typeof indexedDB !== 'undefined') void open().catch(report);
  return stop;
}

function done(id: string) {
  waitingShares.set(waitingShares.get().filter((share) => share.id !== id));
}

/**
 * Makes the share's task and returns its id, which is the share's. The share is let go of once
 * the task is stored on the device or the server has it. Until then it would show again.
 */
export function saveShare(id: string, projectId: string, notes: string, fields: NewTask) {
  const userId = getSignedInUser()?.id;
  // Saved by another tab, where the browser cannot keep it to one.
  if (!getTask(id)) {
    const { transaction } = insertTask(projectId, {
      ...fields,
      id,
      description: plainDescription(notes),
    });
    void waitForPendingWritesStored()
      .then(async () => {
        if (userId && transaction.state !== 'failed') await finishIncomingShare(id, userId, false);
      })
      .catch((error: unknown) => console.warn('A shared task is not stored yet', error))
      .finally(() => letGo(id));
  } else if (userId) {
    void finishIncomingShare(id, userId, false)
      .catch((error: unknown) => console.warn('A saved share is still on this device', error))
      .finally(() => letGo(id));
  }
  done(id);
  return id;
}

/** Cancels a share for good. Does nothing for one that was saved. */
export function dismissShare(id: string) {
  if (!waitingShares.get().some((share) => share.id === id)) return;
  done(id);
  const userId = getSignedInUser()?.id;
  if (!userId) return letGo(id);
  void finishIncomingShare(id, userId, true)
    .catch((error: unknown) => console.warn('A canceled share is still on this device', error))
    .finally(() => letGo(id));
}

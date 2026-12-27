import { Capacitor } from '@capacitor/core';
import { addFiles, tellRefused } from './attachFiles';
import { sortFiles } from './attachmentLimits';
import { getSignedInUser } from './auth';
import { tasksCollection, waitForPendingWritesStored } from './collections';
import { attachmentsRefused } from './compatibility';
import { onShareArrived } from './shareClaims';
import { plainDescription, type ShareDraft, shareDraft } from './shareDraft';
import {
  awaitSharedFiles,
  claimIncomingShare,
  countShareFailure,
  dropSharedFiles,
  fileProblemMessage,
  finishIncomingShare,
  getIncomingShare,
  markShareSaved,
  onInboxChange,
  pendingIncomingShares,
  readSharedFiles,
  type SharedFile,
  takeRefusedFiles,
} from './shareInbox';
import { isHeld, noteSaving, untilSignOutMark } from './signOutMark';
import { hasArrived, type ListedFile } from './stagedFiles';
import { startupPhases } from './startupPhases';
import { createStore } from './store';
import { getTask, insertTask, type NewTask } from './tasks';

/**
 * The account's shares (ADR 0026): which ones wait for the capture window, and what saving or
 * canceling one does. Nothing becomes a task until the person saves it.
 */

/** The shares for the capture window to show, one after the other. */
export const waitingShares = createStore<readonly ShareDraft[]>([]);

/**
 * The files of those shares, by the share. They arrive one after another while its window is open,
 * so they are not part of the draft that it opened with.
 */
export const waitingFiles = createStore<Readonly<Record<string, readonly ListedFile[]>>>({});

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

const isWaiting = (id: string) => waitingShares.get().some((share) => share.id === id);

/** Files that were left out here, for a read of the inbox that began before it knew. */
const leftOut = new Set<string>();

function listFiles(id: string, files: readonly ListedFile[] | null) {
  const { [id]: _, ...others } = waitingFiles.get();
  waitingFiles.set(files ? { ...others, [id]: files } : others);
}

const toFile = ({ name, type }: SharedFile, blob: Blob) => new File([blob], name, { type });

const tellLost = (files: readonly { name: string }[]) =>
  tellRefused(files.map(({ name }) => ({ name, reason: fileProblemMessage.storage })));

/** Brings the list of a share's files up to date with the inbox, while `isOpen`. */
async function readFiles(id: string, isOpen = () => isWaiting(id)) {
  const files = (await getIncomingShare(id))?.files ?? [];
  const before = new Map(
    (waitingFiles.get()[id] ?? []).filter(hasArrived).map((file) => [file.id, file]),
  );
  const isNew = ({ id, ready }: SharedFile) => ready && !before.has(id);
  const blobs = await readSharedFiles(files.filter(isNew).map((file) => file.id));
  // Saved or canceled meanwhile, which takes the bytes away too.
  if (!isOpen()) return;
  const lost = files.filter((file) => isNew(file) && !blobs.has(file.id) && !leftOut.has(file.id));
  const listed = files.flatMap((file): ListedFile[] => {
    if (leftOut.has(file.id) || lost.includes(file)) return [];
    const known = before.get(file.id);
    if (known) return [known];
    const blob = blobs.get(file.id);
    return [{ id: file.id, file: blob ? toFile(file, blob) : file }];
  });
  listFiles(id, listed);
  if (!lost.length) return;
  // The browser can drop what it stored.
  tellLost(lost);
  await dropSharedFiles(
    id,
    lost.map((file) => file.id),
  );
}

/** One read at a time, and one more for all that changes meanwhile. */
let reading: Promise<void> | null = null;
let readAgain = false;
function readWaitingFiles() {
  readAgain = true;
  reading ??= (async () => {
    while (readAgain) {
      readAgain = false;
      for (const { id } of waitingShares.get())
        await readFiles(id).catch((error: unknown) =>
          console.error('Could not read shared files', error),
        );
    }
  })().finally(() => {
    reading = null;
  });
}

let checking = Promise.resolve();
/**
 * Leaves out the files of a waiting share that the server would not take in this workspace, those
 * still on their way included, and tells the person of all that were left out.
 */
export function checkSharedFiles(id: string, workspaceId: string) {
  checking = checking
    .then(async () => {
      if (!isWaiting(id)) return;
      const told = await takeRefusedFiles(id);
      tellRefused(told.map(({ name, reason }) => ({ name, reason: fileProblemMessage[reason] })));
      const files = (waitingFiles.get()[id] ?? []).flatMap(({ id, file }) =>
        file.size ? [{ id, name: file.name, type: file.type, size: file.size }] : [],
      );
      if (!files.length) return;
      const { accepted, refused } = await sortFiles(workspaceId, files);
      // Saved meanwhile: the server decides.
      if (!refused.length || !isWaiting(id)) return;
      tellRefused(refused);
      leaveOut(
        id,
        files.filter((file) => !accepted.includes(file)).map((file) => file.id),
      );
    })
    .catch((error: unknown) => console.error('Could not check shared files', error));
}

function leaveOut(id: string, fileIds: readonly string[]) {
  for (const fileId of fileIds) leftOut.add(fileId);
  listFiles(
    id,
    (waitingFiles.get()[id] ?? []).filter((file) => !fileIds.includes(file.id)),
  );
  void dropSharedFiles(id, fileIds).catch((error: unknown) =>
    console.warn('A file that was left out is still on this device', error),
  );
}

/** Leaves a file out of a share that waits. It is gone from the device at once. */
export const leaveOutSharedFile = (id: string, fileId: string) => leaveOut(id, [fileId]);

/** How often attaching a file is tried, once per start of the app: the phone can be full. */
const MAX_FAILURES = 3;
const TASK_POLL_MS = 1000;

/** Resolves with whether a saved share's task is still there, once the device can tell. */
async function hasTask(id: string) {
  while (!getTask(id) && !tasksCollection.isReady())
    await new Promise((resolve) => setTimeout(resolve, TASK_POLL_MS));
  return !!getTask(id);
}

/**
 * Attaches the files of a share that has become a task, and lets go of it. Each leaves the share
 * once it is attached, under the same id, so this can be cut off anywhere and done again. One that
 * the device could not keep stays for the next start: this can be its only copy.
 */
async function finishSaved(id: string, userId: string) {
  const share = await markShareSaved(id);
  if (!share || share.complete || share.userId !== userId) return;
  const isLast = share.failures + 1 >= MAX_FAILURES;
  const note = isLast ? '' : ' Throw will try again when it next starts.';
  let hasFailed = false;
  // Without its task there is nothing to attach them to.
  for (const file of share.files.length && (await hasTask(id)) ? share.files : []) {
    if (!leftOut.has(file.id)) {
      const bytes = (await readSharedFiles([file.id])).get(file.id);
      if (!bytes) tellLost([file]);
      else {
        // An account that is signing out takes no files. One that stays after all must not lose them.
        await untilSignOutMark(() => !isHeld(userId));
        // The person is told of one that could not be attached.
        const { failed } = await addFiles(id, [toFile(file, bytes)], null, [file.id], note);
        if (failed.length && !isLast) {
          hasFailed = true;
          continue;
        }
      }
    }
    await dropSharedFiles(id, [file.id]);
  }
  if (hasFailed) await countShareFailure(id);
  else await finishIncomingShare(id, userId, false);
}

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
    // Saved before, by an app that was closed before it had attached the files or could note that.
    if (!share.saved) await tasksRead();
    if (share.saved || getTask(id)) {
      // It can take long, and the next share need not wait for it.
      void finishSaved(id, userId)
        .catch((error: unknown) => console.warn('A saved share is still on this device', error))
        .finally(() => letGo(id));
      return;
    }
    await readFiles(id, () => true);
    waitingShares.set([...waitingShares.get(), shareDraft(share)]);
    // The files can have changed before this was listed.
    readWaitingFiles();
    // In the Android app `nativeShares.ts` knows what still comes.
    if (!Capacitor.isNativePlatform())
      void awaitSharedFiles(id).catch((error: unknown) =>
        console.error('Could not wait for shared files', error),
      );
  } catch (error) {
    if (!isWaiting(id)) letGo(id);
    throw error;
  }
}

/** Shows the account's shares as they arrive, and those that still wait. Returns how to stop. */
export function watchIncomingShares() {
  const userId = getSignedInUser()?.id;
  if (!userId) return () => {};
  const report = (error: unknown) => console.error('Could not open a share', error);
  const stops = [
    onShareArrived((id) => void show(id, userId).catch(report)),
    onInboxChange(readWaitingFiles),
  ];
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
  return () => {
    for (const stop of stops) stop();
  };
}

function done(id: string) {
  waitingShares.set(waitingShares.get().filter((share) => share.id !== id));
  listFiles(id, null);
}

const STORED_RETRY_MS = 1000;

/** Resolves once a new task is stored on the device or the server has it, or with false if neither can be. */
async function isStored(transaction: ReturnType<typeof insertTask>['transaction']) {
  const hasFailed = () => transaction.state === 'failed';
  while (!hasFailed()) {
    try {
      await waitForPendingWritesStored();
      break;
    } catch (error) {
      console.warn('A shared task is not stored yet', error);
      await new Promise((resolve) => setTimeout(resolve, STORED_RETRY_MS));
    }
  }
  return !hasFailed();
}

/**
 * Makes the share's task and returns its id, which is the share's. Once the task is stored on the
 * device or the server has it, the files are attached and the share is let go of. Until then it
 * would show again.
 */
export function saveShare(id: string, projectId: string, notes: string, fields: NewTask) {
  const userId = getSignedInUser()?.id;
  // Saved by another tab, where the browser cannot keep it to one.
  const transaction = getTask(id)
    ? null
    : insertTask(projectId, { ...fields, id, description: plainDescription(notes) }).transaction;
  // The window said that only the text would be kept.
  if (attachmentsRefused()) {
    const files = waitingFiles.get()[id] ?? [];
    if (files.length)
      leaveOut(
        id,
        files.map((file) => file.id),
      );
  }
  const save = async () => {
    if (transaction && !(await isStored(transaction))) return false;
    await markShareSaved(id);
    return true;
  };
  const finish = async () => {
    // A sign-out counts the files only once the share says that it is saved.
    if ((await noteSaving(save())) && userId) await finishSaved(id, userId);
  };
  void finish()
    .catch((error: unknown) => console.warn('A saved share is still on this device', error))
    .finally(() => letGo(id));
  done(id);
  return id;
}

/** Cancels a share for good. Does nothing for one that was saved. */
export function dismissShare(id: string) {
  if (!isWaiting(id)) return;
  done(id);
  const userId = getSignedInUser()?.id;
  if (!userId) return letGo(id);
  // Saved after all: its task came too late for `show` to know.
  void (getTask(id) ? finishSaved(id, userId) : finishIncomingShare(id, userId, true))
    .catch((error: unknown) => console.warn('A canceled share is still on this device', error))
    .finally(() => letGo(id));
}

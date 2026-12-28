import {
  type Attachment,
  attachmentKind,
  attachmentMimeTypeSchema,
  attachmentNameSchema,
  MAX_ATTACHMENT_NAME_LENGTH,
  MAX_ATTACHMENT_SIZE,
} from '@throw/shared';
import { useMemo } from 'react';
import { toast } from 'sonner';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { api } from './api';
import { AttachmentStore, type Upload } from './attachmentStore';
import { AttachmentUrls, type AttachmentVariant, useSource } from './attachmentUrls';
import { pageAccountGone } from './auth';
import {
  attachmentsCollection,
  commentsCollection,
  isSigningOut,
  keepsWaitingFiles,
  placeOfParent,
  signedInUserId,
  syncedAttachment,
  tasksCollection,
  useAttachmentRows,
  watchAttachmentRows,
  write,
} from './collections';
import { attachmentsSupported, checkCompatibility } from './compatibility';
import { HeldRemovals, useHeldRemovals } from './heldRemovals';
import { isHeld, onMarkChange } from './signOutMark';
import { createStore } from './store';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';
import { UploadQueue, type UploadStatus } from './uploadQueue';

export type { AttachmentSource } from './attachmentUrls';
export type { UploadDelay, UploadFailure, UploadStatus } from './uploadQueue';

/**
 * Files on tasks and comments (ADR 0025): what components use to show and change them. A new one
 * is kept in the device's store until the server has it (`uploadQueue.ts`), and shows from there.
 */

/** A file as the device has it. */
export type TaskAttachment = Attachment & {
  /** How this device's upload of it stands, or null when it has none to do. */
  upload: UploadStatus | null;
};

const store = signedInUserId
  ? // An account that is leaving, or that has left while this page is still open, keeps nothing.
    new AttachmentStore(signedInUserId, () => isSigningOut() || pageAccountGone())
  : null;
/** Whether no change may be saved or sent now: the account is signing out, or they are counted. */
const isAccountHeld = () => signedInUserId !== null && isHeld(signedInUserId);
const urls = store && new AttachmentUrls(store);

/** How long a finished upload covers for a row that does not come. */
const ARRIVAL_MS = 30_000;
/** How long after rows went to look for copies nothing needs: a shape fetched anew empties first. */
const SWEEP_MS = 5000;

type Local = {
  uploads: readonly Upload[];
  /** Uploads that are done in the store, for a tab whose rows are behind. */
  finished: ReadonlyMap<string, { upload: Upload; until: number }>;
  statuses: Readonly<Record<string, UploadStatus>>;
};
const local = createStore<Local>({ uploads: [], finished: new Map(), statuses: {} });
/** Whether `local` has the store's uploads yet. */
let hasReadUploads = false;

/** Tabs tell each other what changed. The one that sends says how it goes. */
const channel =
  signedInUserId && typeof BroadcastChannel !== 'undefined'
    ? new BroadcastChannel(`throw-files-${signedInUserId}`)
    : null;
type Message =
  | { type: 'changed'; forgotten?: string }
  | { type: 'status'; statuses: Record<string, UploadStatus> }
  /** A new tab asks how the uploads stand. */
  | { type: 'hello' };
const tell = (message: Message) => channel?.postMessage(message);

/** Whether the synced rows say of a file what the server was told. */
function hasArrived({ id, removed, renamed, name }: Upload) {
  const row = syncedAttachment(id);
  if (removed) return !row;
  return row?.status === 'ready' && (!renamed || row.name === name);
}

async function readUploads() {
  if (!store) return;
  const uploads = await store.uploads().catch(() => null);
  if (!uploads) return;
  const { uploads: before, finished: last, statuses } = local.get();
  const now = performance.now();
  const finished = new Map(last);
  for (const upload of before)
    if (upload.uploaded || upload.removed)
      finished.set(upload.id, { upload, until: now + ARRIVAL_MS });
  for (const { id } of uploads) finished.delete(id);
  local.set({ uploads, finished: withoutArrived(finished), statuses });
  if (hasReadUploads) return;
  hasReadUploads = true;
  removals?.check();
}

function withoutArrived(finished: Local['finished']): Local['finished'] {
  const now = performance.now();
  // One that was removed stays hidden the whole time: `useSteadyRows` holds a task's last row on.
  const left = [...finished].filter(
    ([, { upload, until }]) => until > now && (upload.removed || !hasArrived(upload)),
  );
  return left.length === finished.size ? finished : new Map(left);
}

const queue =
  store &&
  new UploadQueue({
    store,
    send: {
      create: api.createAttachment,
      upload: api.uploadAttachment,
      rename: (id, name, signal) => api.renameAttachment(id, { name }, signal),
      remove: api.removeAttachment,
    },
    takesFiles: async (again) => {
      await checkCompatibility(again);
      return attachmentsSupported();
    },
    parentOf: ({ taskId, commentId }) => placeOfParent(taskId, commentId),
    // Rows that are not here yet, as at the start, say nothing.
    isParentGone: ({ taskId, commentId }) =>
      (tasksCollection.isReady() && !tasksCollection.has(taskId)) ||
      (commentId !== null && commentsCollection.isReady() && !commentsCollection.has(commentId)),
    isHeld: isAccountHeld,
    whenArrived: (upload) =>
      new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          stop();
          resolve();
        };
        const timer = setTimeout(finish, ARRIVAL_MS);
        const stop = watchAttachmentRows(() => hasArrived(upload) && finish());
        if (hasArrived(upload)) finish();
      }),
    onChange: (forgotten) => {
      if (forgotten) urls?.forget(forgotten);
      tell({ type: 'changed', forgotten });
      void readUploads();
    },
    onStatus: (statuses) => {
      const next = Object.fromEntries(statuses);
      local.set({ ...local.get(), statuses: next });
      tell({ type: 'status', statuses: next });
    },
    onDropped: ({ name, taskId, commentId }) => {
      // Only its author deletes a comment, and does not need to be told of its files.
      if (commentId && tasksCollection.has(taskId)) return;
      toast.error(`“${name}” was not attached`, { description: 'Its task was deleted.' });
    },
  });

/** Something was changed in the store by this tab. Resolves once this tab shows it. */
async function changed(forgotten?: string) {
  tell({ type: 'changed', forgotten });
  void queue?.check();
  await readUploads();
}

/** Whether a file's task or comment goes with a discarded change. The server never had it then. */
const isParentLost = (
  { taskId, commentId, announced, parentSeen }: Upload,
  isLost: (collectionId: string, key: string) => boolean,
) =>
  !announced &&
  !parentSeen &&
  (isLost('tasks', taskId) || (commentId !== null && isLost('comments', commentId)));
if (store)
  keepsWaitingFiles({
    count: (isLost) => local.get().uploads.filter((each) => isParentLost(each, isLost)).length,
    drop: async (isLost) => {
      // From the store: a page that has just opened has not read them yet.
      for (const upload of await store.uploads()) {
        if (!isParentLost(upload, isLost)) continue;
        await store.cancel(upload.id);
        urls?.forget(upload.id);
        await changed(upload.id);
      }
    },
  });

/**
 * Shows and sends the account's files while the app is open: one tab sends, and the next in line
 * goes on when it closes. Returns how to stop.
 */
export function watchAttachments() {
  if (!store || !queue) return () => {};
  const files = store;
  const uploads = queue;
  const stopped = new AbortController();
  const { signal } = stopped;
  let isSending = false;

  let sweeping: ReturnType<typeof setTimeout> | undefined;
  /** Deletes the copies of files that are gone. Only when the server has said what there is. */
  const sweep = async () => {
    if (!isSending || !attachmentsCollection.isReady()) return;
    const gone = await files.sweep((id) => attachmentsCollection.has(id)).catch(() => []);
    for (const id of gone) {
      urls?.forget(id);
      tell({ type: 'changed', forgotten: id });
    }
  };
  const scheduleSweep = () => {
    clearTimeout(sweeping);
    if (!signal.aborted) sweeping = setTimeout(sweep, SWEEP_MS);
  };

  const send = async () => {
    if (signal.aborted) return;
    isSending = true;
    // What the tab before this one said of them.
    local.set({ ...local.get(), statuses: {} });
    scheduleSweep();
    await uploads.run(signal);
    isSending = false;
  };
  // Without Web Locks, which browsers have only on secure origins, two tabs could send a file at
  // once. The server takes one of them.
  if (navigator.locks)
    navigator.locks
      .request(`throw-files-${signedInUserId}`, { signal }, send)
      // Stopped before its turn came.
      .catch(() => {});
  else void send();

  const onMessage = ({ data }: MessageEvent<Message>) => {
    if (data.type === 'status') local.set({ ...local.get(), statuses: data.statuses });
    else if (data.type === 'hello')
      isSending && tell({ type: 'status', statuses: local.get().statuses });
    else {
      if (data.forgotten) urls?.forget(data.forgotten);
      void readUploads();
      if (isSending) void uploads.check();
    }
  };
  channel?.addEventListener('message', onMessage);
  const stopRemovals = removals?.watch();
  tell({ type: 'hello' });
  void readUploads();

  const stopRows = watchAttachmentRows(() => {
    const { finished } = local.get();
    const left = withoutArrived(finished);
    if (left !== finished) local.set({ ...local.get(), finished: left });
    scheduleSweep();
    removals?.check();
  });
  attachmentsCollection.onFirstReady(() => {
    scheduleSweep();
    removals?.check();
  });

  let last = getSyncStatus();
  const stopStatus = subscribeToSyncStatus(() => {
    const status = getSyncStatus();
    // A change has left the outbox, maybe the one that creates a file's task.
    if (status.pending < last.pending) uploads.retry('parent');
    if (last.offline && !status.offline) uploads.retry('offline', 'server');
    if ((last.signedOut && !status.signedOut) || (last.incompatibility && !status.incompatibility))
      uploads.retry(null);
    last = status;
  });
  const stopMark = onMarkChange(signedInUserId ?? '', () => {
    // One on its way goes on while the changes are counted, which may call the sign-out off.
    if (isSigningOut()) uploads.hold();
    if (isAccountHeld()) return;
    uploads.retry();
    removals?.check();
  });
  const onOnline = () => uploads.retry('offline', 'no-storage', 'server');
  window.addEventListener('online', onOnline);

  return () => {
    stopped.abort();
    clearTimeout(sweeping);
    stopRemovals?.();
    stopRows();
    stopStatus();
    stopMark();
    window.removeEventListener('online', onOnline);
    channel?.removeEventListener('message', onMessage);
  };
}

function requireCommentAuthor(commentId: string) {
  const comment = commentsCollection.get(commentId);
  if (!comment) throw new Error('Comment not found');
  if (comment.userId === null || comment.userId !== signedInUserId)
    throw new Error('Only the author can change a comment’s files');
  return comment;
}

/** A name the server takes, with its extension kept when it is too long. */
function nameOf(file: File) {
  const extension = /\.[^.]{1,16}$/.exec(file.name)?.[0] ?? '';
  const name =
    file.name.length > MAX_ATTACHMENT_NAME_LENGTH
      ? file.name.slice(0, MAX_ATTACHMENT_NAME_LENGTH - extension.length) + extension
      : file.name;
  return attachmentNameSchema.safeParse(name).data ?? 'Attachment';
}

/**
 * Attaches a file to a task, or to a comment on it that the user wrote, offline too. Resolves with
 * its id once the device has kept it: from then on it shows and is sent, also after a reload.
 * Rejects when the device could not, with a message for the user. The server can still refuse it,
 * which its `upload` then says. With an `id` that is a file already, nothing is added.
 */
export async function addAttachment(
  taskId: string,
  file: File,
  commentId: string | null = null,
  id = uuidv7(),
): Promise<string> {
  if (attachmentsCollection.has(id)) return id;
  const task = tasksCollection.get(taskId);
  if (!task) throw new Error('Task not found');
  if (commentId && requireCommentAuthor(commentId).taskId !== taskId)
    throw new Error('The comment is on another task');
  if (!store || isAccountHeld()) throw new Error('This account is signing out.');
  if (file.size === 0) throw new Error('The file is empty.');
  if (file.size > MAX_ATTACHMENT_SIZE) throw new Error('The file is too large.');
  const mimeType = attachmentMimeTypeSchema.safeParse(file.type).data ?? 'application/octet-stream';
  // An address made of the copy opens in the app's own origin, where a page could run. So only
  // what a browser draws or plays keeps its type.
  const isPlain = attachmentKind(mimeType) === 'file';
  const copy = file.slice(0, file.size, isPlain ? 'application/octet-stream' : mimeType);
  try {
    await store.add(
      {
        id,
        workspaceId: task.workspaceId,
        projectId: task.projectId,
        taskId,
        commentId,
        userId: signedInUserId,
        name: nameOf(file),
        mimeType,
        size: file.size,
        addedAt: Date.now(),
        announced: false,
        parentSeen: false,
        uploaded: false,
        renamed: false,
        removed: false,
        confirmed: false,
        failure: null,
      },
      copy,
    );
  } catch (error) {
    const isFull = error instanceof DOMException && error.name === 'QuotaExceededError';
    throw new Error(
      isFull
        ? 'This device has no room for the file.'
        : 'This device could not read or keep the file.',
      { cause: error },
    );
  }
  await changed();
  return id;
}

/** An upload that is done in the store, though this tab has no row for it yet. */
const finishedUpload = (id: string) => local.get().finished.get(id)?.upload;

function requireChangeable(id: string) {
  const upload = local.get().uploads.find((each) => each.id === id) ?? finishedUpload(id);
  const file = attachmentsCollection.get(id) ?? upload;
  if (!file) throw new Error('File not found');
  if (file.commentId) requireCommentAuthor(file.commentId);
}

/**
 * The answer of the store about a file, or undefined when the store cannot be used, as on a device
 * whose disk is full. A file with a row can be changed without it.
 */
const fromStore = <T>(id: string, answer: Promise<T> | undefined): Promise<T | undefined> =>
  Promise.resolve(answer).catch((error: unknown) => {
    if (!attachmentsCollection.has(id)) throw error;
    return undefined;
  });

/** Renames a file, offline too. Any member can on a task, and only the author on a comment. */
export async function renameAttachment(id: string, name: string) {
  requireChangeable(id);
  if (isAccountHeld()) throw new Error('This account is signing out.');
  const valid = attachmentNameSchema.parse(name);
  const rename = (upload: Upload) => ({
    ...upload,
    name: valid,
    renamed: upload.announced && (upload.renamed || upload.name !== valid),
    confirmed: upload.confirmed && upload.name === valid,
  });
  const upload = await fromStore(id, store?.change(id, rename));
  if (upload) return changed();
  if (attachmentsCollection.has(id)) {
    if (attachmentsCollection.get(id)?.name === valid) return;
    write(() =>
      attachmentsCollection.update(id, (draft) => {
        draft.name = valid;
      }),
    );
    return;
  }
  const finished = finishedUpload(id);
  if (!finished || finished.removed) return;
  await store?.resume(rename(finished));
  await changed();
}

/**
 * Removes a file from its task or comment, offline too, or stops its upload. The same people can as
 * can rename it.
 */
export async function removeAttachment(id: string) {
  requireChangeable(id);
  if (await fromStore(id, store?.cancel(id))) {
    urls?.forget(id);
    return changed(id);
  }
  if (attachmentsCollection.has(id)) {
    write(() => attachmentsCollection.delete(id));
    return;
  }
  const finished = finishedUpload(id);
  if (!finished || finished.removed) return;
  await store?.resume({ ...finished, removed: true, confirmed: false });
  await changed(id);
}

/** Whether a file is here, or null when its row may only be on its way. */
function isHere(id: string) {
  const { uploads, finished } = local.get();
  if (attachmentsCollection.has(id) || finished.has(id)) return true;
  if (uploads.some((upload) => upload.id === id)) return true;
  return attachmentsCollection.isReady() && hasReadUploads ? false : null;
}

const undoToast = (id: string) => `undo-file-${id}`;

const removals =
  signedInUserId === null
    ? null
    : new HeldRemovals({
        userId: signedInUserId,
        remove: removeAttachment,
        isHere,
        isHeld: isAccountHeld,
        onSettled: (id) => toast.dismiss(undoToast(id)),
      });

/**
 * Removes a file and offers to undo that. It is hidden at once, in every tab, and removed when the
 * offer ends (`heldRemovals.ts`).
 */
export function removeAttachmentWithUndo({ id, name }: Pick<Attachment, 'id' | 'name'>) {
  requireChangeable(id);
  if (!removals) return;
  removals.hold(id);
  const settle = () => void removals.settle(id);
  toast(`“${name}” removed`, {
    id: undoToast(id),
    duration: 8000,
    action: { label: 'Undo', onClick: () => removals.undo(id) },
    onAutoClose: settle,
    onDismiss: settle,
  });
}

/** Tries a file again that the server refused or this device could not read. */
export async function retryAttachment(id: string) {
  await store?.change(id, (upload) => ({ ...upload, failure: null }));
  await changed();
}

const failureCode = z.enum([
  'TOO_LARGE',
  'QUOTA_FULL',
  'TYPE_REFUSED',
  'SIZE_MISMATCH',
  'NO_STORAGE',
  'NO_SPACE',
  'UNREADABLE',
  'REFUSED',
]);

function statusOf(upload: Upload, statuses: Local['statuses']): UploadStatus | null {
  if (upload.uploaded) return null;
  if (upload.failure) {
    const code = failureCode.catch('REFUSED').parse(upload.failure.code);
    return { state: 'failed', code, message: upload.failure.message };
  }
  return statuses[upload.id] ?? { state: 'waiting', reason: null };
}

/** An upload as the row it will be. */
function rowOf(upload: Upload): Attachment {
  const { id, workspaceId, projectId, taskId, commentId, userId, name, mimeType, size } = upload;
  return {
    id,
    workspaceId,
    projectId,
    taskId,
    commentId,
    userId,
    name,
    mimeType,
    kind: attachmentKind(mimeType),
    size,
    status: upload.uploaded ? 'ready' : 'pending',
    width: null,
    height: null,
    durationMs: null,
    frameRate: null,
    hasPreview: false,
    createdAt: new Date(upload.addedAt).toISOString(),
  };
}

/** The synced rows with this device's uploads over them, in the order they were attached. */
export function mergeAttachments(
  rows: readonly Attachment[],
  uploads: readonly Upload[],
  statuses: Local['statuses'],
): TaskAttachment[] {
  const files = new Map<string, TaskAttachment>(
    rows.map((row) => [row.id, { ...row, upload: null }]),
  );
  for (const upload of uploads) {
    const { id, name } = upload;
    if (upload.removed) {
      files.delete(id);
      continue;
    }
    const row = files.get(id);
    // The row knows more: its size on screen, and whether there is a preview.
    if (row?.status === 'ready') files.set(id, { ...row, name: upload.renamed ? name : row.name });
    else files.set(id, { ...rowOf(upload), upload: statusOf(upload, statuses) });
  }
  return [...files.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** Finished uploads come first, so that one taken up again stands over them. */
const ownUploads = ({ uploads, finished }: Local, taskId: string) =>
  [...[...finished.values()].map(({ upload }) => upload), ...uploads].filter(
    (upload) => upload.taskId === taskId,
  );

/** A task's files as the device holds them now, outside React. */
export function readTaskAttachments(taskId: string) {
  const rows = [...attachmentsCollection.values()].filter((row) => row.taskId === taskId);
  return mergeAttachments(rows, ownUploads(local.get(), taskId), local.get().statuses).filter(
    ({ id }) => !removals?.has(id),
  );
}

/**
 * Every file of a task, in the order they were attached: those on the task itself have no
 * `commentId`, and the others name their comment.
 */
export function useTaskAttachments(taskId: string) {
  const { rows, isLoading } = useAttachmentRows(taskId);
  const own = local.use();
  const held = useHeldRemovals(signedInUserId);
  const attachments = useMemo(
    () =>
      mergeAttachments(rows, ownUploads(own, taskId), own.statuses).filter(
        ({ id }) => !(id in held),
      ),
    [rows, own, taskId, held],
  );
  return { attachments, isLoading };
}

/**
 * Something to show for a file: `preview` for an `<img>`, and `original` for the viewer, a player
 * or a download. The device's own copy comes first, then the server's.
 */
export const useAttachmentSource = (file: Attachment, variant: AttachmentVariant) =>
  useSource(urls, file, variant);

/** `useAttachmentSource` outside React. Rejects when the server has to be asked and cannot be. */
export const findAttachmentSource = async (file: Attachment, variant: AttachmentVariant) =>
  (await urls?.find(file, variant)) ?? null;

/**
 * A link to the original on the server, or null for a file it does not have. For what cannot read
 * this device's copy, as the browser that the Android app hands links to.
 */
export const findAttachmentLink = async (file: Attachment) =>
  (await urls?.serverLink(file)) ?? null;

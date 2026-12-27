import { findBareUrls } from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { formatSize } from './fileSize';

/**
 * What other apps shared into Throw, kept on this device until it is saved as a task or
 * canceled (ADR 0026). The service worker writes here too, and nobody has to be signed in, so
 * this holds no account's data store: a share only says whose it is.
 */

/** How many files one share may hold, and how large each may be. The server may take less. */
export const MAX_SHARED_FILES = 20;
export const MAX_SHARED_FILE_SIZE = 1024 ** 3;

/** Why a file of a share was left out. Also what Android reports. */
export const fileProblemSchema = z.enum([
  'large',
  'blank',
  'unreadable',
  'full',
  'many',
  'storage',
]);
export type FileProblem = z.infer<typeof fileProblemSchema>;
export const fileProblemMessage: Record<FileProblem, string> = {
  large: `Throw takes files up to ${formatSize(MAX_SHARED_FILE_SIZE)} from other apps.`,
  blank: 'It is empty.',
  unreadable: 'The other app did not send all of it.',
  full: 'This device has no room for it.',
  many: `Throw takes up to ${MAX_SHARED_FILES} files at a time from other apps.`,
  storage: 'This device could not keep it.',
};

const sharedFileSchema = z.object({
  /** Also the id of the attachment it becomes, so that it can only ever become one. */
  id: z.uuid({ version: 'v7' }),
  name: z.string(),
  type: z.string(),
  /** What the other app says until the file is here, if it says. */
  size: z.number().nullable(),
  /** Whether the inbox has its bytes. They are in a record of their own (`fileRecordSchema`). */
  ready: z.boolean(),
});
export type SharedFile = z.infer<typeof sharedFileSchema>;

export const incomingShareSchema = z.object({
  /** Also the id of the task it becomes, so that it can only ever become one. */
  id: z.uuid({ version: 'v7' }),
  title: z.string(),
  text: z.string(),
  url: z.string(),
  files: z.array(sharedFileSchema),
  /** Files that were left out, until the person has been told. */
  refused: z.array(z.object({ name: z.string(), reason: fileProblemSchema })).default([]),
  /** Null until an account takes it, as when nobody was signed in when it arrived. */
  userId: z.string().nullable(),
  /** Its task is made, and only its files are left to attach. */
  saved: z.boolean().default(false),
  /** How often attaching them has failed. */
  failures: z.number().default(0),
  /** Saved or canceled. Its content is gone, and the rest stays as a receipt. */
  complete: z.boolean(),
  dismissed: z.boolean().optional(),
});
export type IncomingShare = z.infer<typeof incomingShareSchema>;

/**
 * A file's bytes, in the same store as the shares: both change in one step, claiming a share does
 * not copy its files, and the database keeps the version that earlier builds open.
 */
const fileRecordSchema = z.object({
  id: z.string(),
  shareId: z.string(),
  blob: z.instanceof(Blob),
});

/** Why nothing could be taken from a share. Also what the worker and Android report. */
export const shareErrorSchema = z.enum([
  'empty',
  'files',
  'storage',
  ...fileProblemSchema.exclude(['many', 'storage']).options,
]);
export type ShareError = z.infer<typeof shareErrorSchema>;
export const shareErrorMessage: Record<ShareError, string> = {
  empty: 'The other app did not send anything.',
  // What builds from before files stored.
  files: 'The files could not be read. Share them again.',
  storage: 'Could not keep what you shared on this device. Share it again.',
  large: `That is too large. ${fileProblemMessage.large}`,
  blank: 'The file you shared is empty.',
  unreadable: 'The other app did not send all of what you shared. Share it again.',
  full: 'This device has no room for what you shared. Free up some space and share it again.',
};

const MAX_TITLE = 2000;
const MAX_TEXT = 20_000;
const MAX_URL = 8000;

/** Control characters and half characters, which the server's database does not take. */
const UNSTORABLE = /(?![\n\t])\p{Cc}|\p{Cs}/gu;

function plain(value: string, max: number) {
  const text = value.replace(/\r\n?/g, '\n').replace(UNSTORABLE, '');
  if (text.length <= max) return text;
  // The cut can leave half a character.
  return `${text.slice(0, max).replace(/\p{Cs}$/u, '')}…`;
}

/** A browser ends the words it shares with their address, which has to outlast the cut. */
function plainText(value: string) {
  const text = plain(value, MAX_TEXT);
  if (value.length <= MAX_TEXT) return text;
  const link = findBareUrls(value.slice(-MAX_URL).trimEnd()).at(-1)?.url;
  return link && value.trimEnd().endsWith(link) ? `${text}\n${link}` : text;
}

const MAX_NAME = 255;
/** Characters that turn the text around them, which can make a name end in what it is not. */
const TURNS_TEXT = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** A file's name without a path or anything that hides what it is. The end is kept if it is long. */
function plainName(name: string) {
  const last = name.split(/[/\\]/).at(-1) ?? '';
  const plainLast = last.slice(-MAX_NAME).replace(UNSTORABLE, '').replace(TURNS_TEXT, '').trim();
  return /^[.\s]*$/.test(plainLast) ? 'Attachment' : plainLast;
}

type Sent = Pick<IncomingShare, 'title' | 'text' | 'url'> &
  Partial<Pick<IncomingShare, 'files' | 'refused'>>;

/** A new share of what another app sent, or null if that is nothing. */
export function newShare(
  sent: Sent,
  { id = uuidv7(), userId = null }: { id?: string; userId?: string | null } = {},
): IncomingShare | null {
  const title = plain(sent.title, MAX_TITLE);
  const text = plainText(sent.text);
  const url = plain(sent.url, MAX_URL);
  const files = (sent.files ?? []).map((file) => ({ ...file, name: plainName(file.name) }));
  const refused = (sent.refused ?? []).map((file) => ({ ...file, name: plainName(file.name) }));
  if (!files.length && ![title, text, url].some((value) => value.trim())) return null;
  return {
    id,
    title,
    text,
    url,
    files,
    refused,
    userId,
    saved: false,
    failures: 0,
    complete: false,
  };
}

const listeners = new Set<() => void>();
let channel: BroadcastChannel | null | undefined;
/** Made when it is needed: not every page that loads this has to do with shares. */
function openChannel() {
  if (channel !== undefined) return channel;
  channel =
    typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('throw-incoming-shares');
  channel?.addEventListener('message', () => {
    for (const listener of listeners) listener();
  });
  return channel;
}

/** Hears of every change to the inbox, also by the service worker and other tabs. */
export function onInboxChange(listener: () => void) {
  openChannel();
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function changed() {
  openChannel()?.postMessage(null);
  for (const listener of listeners) listener();
}

async function transact<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore, fail: (error: unknown) => void) => () => T,
): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('throw-incoming-shares', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('shares', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction('shares', mode);
      const fail = (error: unknown) => {
        reject(error);
        tx.abort();
      };
      const result = action(tx.objectStore('shares'), fail);
      tx.oncomplete = () => resolve(result());
      // Not on `error`, when the transaction does not know yet that there was no room.
      tx.onabort = () => reject(tx.error ?? new Error('The shares could not be changed.'));
    });
  } finally {
    db.close();
  }
}

/**
 * Changes one share as it is now, in one step, so tabs cannot undo each other's. Returns what
 * is stored afterwards. `change` gets null for a share that is not there, and nothing is
 * written if it returns what it got. The bytes of files that it takes out go with them, and
 * `blob` is stored for one that it makes ready.
 */
async function changeShare(
  id: string,
  change: (share: IncomingShare | null) => IncomingShare | null,
  blob?: { fileId: string; blob: Blob },
): Promise<IncomingShare | null> {
  let isChanged = false;
  const share = await transact<IncomingShare | null>('readwrite', (store, fail) => {
    let after: IncomingShare | null = null;
    const request = store.get(id);
    request.onsuccess = () => {
      try {
        const before =
          request.result === undefined ? null : incomingShareSchema.parse(request.result);
        after = change(before);
        if (!after || after === before) return;
        isChanged = true;
        const left = new Set(after.files.map((file) => file.id));
        for (const file of before?.files ?? []) if (!left.has(file.id)) store.delete(file.id);
        if (blob) store.put({ id: blob.fileId, shareId: id, blob: blob.blob });
        store.put(after);
      } catch (error) {
        fail(error);
      }
    };
    return () => after;
  });
  if (isChanged) changed();
  return share;
}

/** Keeps a share. One that was delivered before stays as it is, and is returned. */
export async function addIncomingShare(share: IncomingShare): Promise<IncomingShare> {
  return (await changeShare(share.id, (stored) => stored ?? share)) ?? share;
}

export const getIncomingShare = (id: string) => changeShare(id, (share) => share);

/** Gives a share to an account, unless it has one. Returns the share, whoever has it. */
export const claimIncomingShare = (id: string, userId: string) =>
  changeShare(id, (share) => (share && !share.userId ? { ...share, userId } : share));

/** Leaves only a receipt of an account's share, so it cannot come back. */
export const finishIncomingShare = (id: string, userId: string, dismissed: boolean) =>
  changeShare(id, (share) =>
    share && share.userId === userId && !share.complete
      ? {
          ...share,
          complete: true,
          dismissed,
          title: '',
          text: '',
          url: '',
          files: [],
          refused: [],
        }
      : share,
  );

/** Whether a share still waits for a file. Not once it was saved, canceled or cleared. */
const isAwaited = (share: IncomingShare | null, fileId: string): share is IncomingShare =>
  !!share && !share.complete && share.files.some((file) => file.id === fileId && !file.ready);

/**
 * Stores a file that has arrived, unless its share no longer waits for it. Returns whether the
 * share is still to be dealt with. A file there is no room for is left out, and the rest is kept.
 */
export async function storeSharedFile(id: string, fileId: string, blob: Blob): Promise<boolean> {
  const problem: FileProblem | null =
    blob.size === 0 ? 'blank' : blob.size > MAX_SHARED_FILE_SIZE ? 'large' : null;
  if (problem) return refuseSharedFiles(id, [fileId], problem);
  const store = (share: IncomingShare | null) =>
    isAwaited(share, fileId)
      ? {
          ...share,
          files: share.files.map((file) =>
            file.id === fileId ? { ...file, size: blob.size, ready: true } : file,
          ),
        }
      : share;
  try {
    const share = await changeShare(id, store, { fileId, blob });
    return !!share && !share.complete;
  } catch (error) {
    if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error;
    return refuseSharedFiles(id, [fileId], 'full');
  }
}

/** Leaves out files that have not arrived, and notes why. Without `fileIds`, all of those. */
export async function refuseSharedFiles(
  id: string,
  fileIds: readonly string[] | null,
  reason: FileProblem,
): Promise<boolean> {
  const share = await changeShare(id, (share) => {
    const isRefused = (file: SharedFile) => !file.ready && (!fileIds || fileIds.includes(file.id));
    if (!share?.files.some(isRefused)) return share;
    return {
      ...share,
      files: share.files.filter((file) => !isRefused(file)),
      refused: [
        ...share.refused,
        ...share.files.filter(isRefused).map(({ name }) => ({ name, reason })),
      ],
    };
  });
  return !!share && !share.complete;
}

/** Notes that a share's task is stored, so that it is never offered as a new one again. */
export const markShareSaved = (id: string) =>
  changeShare(id, (share) =>
    share && !share.complete && !share.saved ? { ...share, saved: true } : share,
  );

/** Notes that files could not be attached. Returns how often that has happened. */
export async function countShareFailure(id: string): Promise<number> {
  const share = await changeShare(
    id,
    (share) => share && { ...share, failures: share.failures + 1 },
  );
  return share?.failures ?? 0;
}

/** Takes files out of a share: left out by the person, or attached to its task. */
export const dropSharedFiles = (id: string, fileIds: readonly string[]) =>
  changeShare(id, (share) =>
    share?.files.some((file) => fileIds.includes(file.id))
      ? { ...share, files: share.files.filter((file) => !fileIds.includes(file.id)) }
      : share,
  );

/** Returns the files that were left out and that nobody was told of, and forgets them. */
export async function takeRefusedFiles(id: string): Promise<IncomingShare['refused']> {
  let refused: IncomingShare['refused'] = [];
  await changeShare(id, (share) => {
    refused = share?.refused ?? [];
    return share && refused.length ? { ...share, refused: [] } : share;
  });
  return refused;
}

/** The bytes of files that have arrived, by their ids. Reads none of them into memory. */
export function readSharedFiles(fileIds: readonly string[]): Promise<Map<string, Blob>> {
  return transact('readonly', (store) => {
    const requests = fileIds.map((id) => store.get(id));
    return () =>
      new Map(
        requests.flatMap(({ result }) => {
          const { data } = fileRecordSchema.safeParse(result);
          return data ? [[data.id, data.blob] as const] : [];
        }),
      );
  });
}

/** The shares still to be saved or canceled, oldest first. */
export async function pendingIncomingShares(): Promise<IncomingShare[]> {
  const values = await transact('readonly', (store) => {
    const request = store.getAll();
    return (): unknown[] => request.result;
  });
  return values.flatMap((value) => {
    const share = incomingShareSchema.safeParse(value).data;
    return share && !share.complete ? [share] : [];
  });
}

/**
 * The files of an account's saved shares that have yet to be attached, under the ids they get. Until
 * then they are only here.
 */
export async function unattachedFileIds(userId: string): Promise<string[]> {
  if (typeof indexedDB === 'undefined') return [];
  const shares = await pendingIncomingShares();
  return shares.flatMap(({ saved, userId: owner, files }) =>
    saved && owner === userId ? files.map(({ id }) => id) : [],
  );
}

/**
 * Deletes a signed-out account's shares and receipts. `unclaimed` adds those that nobody has
 * taken: they arrived while that account was in use, so the next one must not get them.
 */
export async function clearIncomingShares(userId: string, { unclaimed = false } = {}) {
  if (typeof indexedDB === 'undefined') return;
  await transact('readwrite', (store) => {
    const request = store.getAll();
    request.onsuccess = () => {
      const records: { id: string; userId?: unknown; shareId?: unknown }[] = request.result;
      const goes = ({ userId: owner }: (typeof records)[number]) =>
        owner === userId || (unclaimed && owner === null);
      const isFile = ({ shareId }: (typeof records)[number]) => shareId !== undefined;
      const left = new Set(
        records.filter((record) => !isFile(record) && !goes(record)).map(({ id }) => id),
      );
      // Files say whose share they are of, not whose they are.
      for (const record of records)
        if (isFile(record) ? !left.has(String(record.shareId)) : !left.has(record.id))
          store.delete(record.id);
    };
    return () => undefined;
  });
  changed();
}

/** Held by the service worker while it stores a share's files. */
const receivingLock = (id: string) => `throw-share-files:${id}`;

/** Leaves out the files that a service worker that was stopped can no longer store. */
export async function awaitSharedFiles(id: string) {
  await globalThis.navigator?.locks?.request(receivingLock(id), () => {});
  await refuseSharedFiles(id, null, 'unreadable');
}

/**
 * Keeps what the installed web app's share target was sent, from the service worker, before it
 * opens a page: a page that starts offline or at the sign-in page could not get at it again.
 * Returns the share's id once its text is stored, and `stored`, which settles when its files are:
 * they can be large, and the page lists them meanwhile. Or returns why there is no share.
 */
export async function captureWebShare(
  form: FormData,
): Promise<{ id: string; stored: Promise<void> } | { error: ShareError }> {
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const files: SharedFile[] = [];
  const refused: IncomingShare['refused'] = [];
  const blobs = new Map<string, Blob>();
  for (const file of form.getAll('files')) {
    // A form without a file sends one that has neither a name nor content.
    if (typeof file === 'string' || (!file.name && !file.size)) continue;
    const { name, type, size } = file;
    const reason =
      size === 0
        ? 'blank'
        : size > MAX_SHARED_FILE_SIZE
          ? 'large'
          : files.length >= MAX_SHARED_FILES
            ? 'many'
            : null;
    if (reason) {
      refused.push({ name, reason });
      continue;
    }
    const id = uuidv7();
    blobs.set(id, file);
    files.push({ id, name, type, size, ready: false });
  }
  const share = newShare({
    title: field('title'),
    text: field('text'),
    url: field('url'),
    files,
    refused,
  });
  if (!share) {
    const reason = refused[0]?.reason;
    return { error: reason && reason !== 'many' ? reason : 'empty' };
  }
  const store = async () => {
    for (const [fileId, blob] of blobs) {
      const isAwaited = await storeSharedFile(share.id, fileId, blob).catch((error: unknown) => {
        console.error('Could not keep a shared file', error);
        return refuseSharedFiles(share.id, [fileId], 'storage');
      });
      if (!isAwaited) return;
    }
  };
  const { locks } = globalThis.navigator ?? {};
  if (!locks) {
    await addIncomingShare(share);
    return { id: share.id, stored: store() };
  }
  return new Promise((resolve, reject) => {
    // Held before anyone can see the share, so that a page never takes its files for lost.
    const stored: Promise<void> = locks.request(receivingLock(share.id), async () => {
      await addIncomingShare(share);
      resolve({ id: share.id, stored });
      await store();
    });
    stored.catch(reject);
  });
}

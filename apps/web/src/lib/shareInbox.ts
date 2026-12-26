import { findBareUrls } from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';

/**
 * What other apps shared into Throw, kept on this device until it is saved as a task or
 * canceled (ADR 0026). The service worker writes here too, and nobody has to be signed in, so
 * this holds no account's data store: a share only says whose it is.
 */

const sharedFileSchema = z.object({
  id: z.uuid({ version: 'v7' }),
  name: z.string(),
  blob: z.instanceof(Blob),
});
export const incomingShareSchema = z.object({
  /** Also the id of the task it becomes, so that it can only ever become one. */
  id: z.uuid({ version: 'v7' }),
  title: z.string(),
  text: z.string(),
  url: z.string(),
  /** Always empty so far. */
  files: z.array(sharedFileSchema),
  /** Null until an account takes it, as when nobody was signed in when it arrived. */
  userId: z.string().nullable(),
  /** Saved or canceled. Its content is gone, and the rest stays as a receipt. */
  complete: z.boolean(),
  dismissed: z.boolean().optional(),
});
export type IncomingShare = z.infer<typeof incomingShareSchema>;

/** Why nothing could be taken from a share. Also what the worker and Android report. */
export const shareErrorSchema = z.enum(['empty', 'files', 'storage']);
export type ShareError = z.infer<typeof shareErrorSchema>;
export const shareErrorMessage: Record<ShareError, string> = {
  empty: 'The other app did not send any text or link.',
  files: 'Throw can’t take files from other apps yet. Share text or a link.',
  storage: 'Could not keep the shared text on this device. Share it again.',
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

/** A new share of what another app sent, or null if that is nothing. */
export function newShare(
  sent: Pick<IncomingShare, 'title' | 'text' | 'url'>,
  { id = uuidv7(), userId = null }: { id?: string; userId?: string | null } = {},
): IncomingShare | null {
  const title = plain(sent.title, MAX_TITLE);
  const text = plainText(sent.text);
  const url = plain(sent.url, MAX_URL);
  if (![title, text, url].some((value) => value.trim())) return null;
  return { id, title, text, url, files: [], userId, complete: false };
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
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/**
 * Changes one share as it is now, in one step, so tabs cannot undo each other's. Returns what
 * is stored afterwards. `change` gets null for a share that is not there, and nothing is
 * written if it returns what it got.
 */
function changeShare(
  id: string,
  change: (share: IncomingShare | null) => IncomingShare | null,
): Promise<IncomingShare | null> {
  return transact('readwrite', (store, fail) => {
    let after: IncomingShare | null = null;
    const request = store.get(id);
    request.onsuccess = () => {
      try {
        const before =
          request.result === undefined ? null : incomingShareSchema.parse(request.result);
        after = change(before);
        if (after && after !== before) store.put(after);
      } catch (error) {
        fail(error);
      }
    };
    return () => after;
  });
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
      ? { ...share, complete: true, dismissed, title: '', text: '', url: '', files: [] }
      : share,
  );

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
 * Deletes a signed-out account's shares and receipts. `unclaimed` adds those that nobody has
 * taken: they arrived while that account was in use, so the next one must not get them.
 */
export async function clearIncomingShares(userId: string, { unclaimed = false } = {}) {
  if (typeof indexedDB === 'undefined') return;
  await transact('readwrite', (store) => {
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const owner: unknown = cursor.value?.userId;
      if (owner === userId || (unclaimed && owner === null)) cursor.delete();
      cursor.continue();
    };
    return () => undefined;
  });
}

/**
 * Keeps what the installed web app's share target was sent, from the service worker, before it
 * opens a page: a page that starts offline or at the sign-in page could not get at it again.
 * Returns the share's id, or null if nothing was sent.
 */
export async function captureWebShare(form: FormData): Promise<string | null> {
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === 'string' ? value : '';
  };
  const share = newShare({ title: field('title'), text: field('text'), url: field('url') });
  return share && (await addIncomingShare(share)).id;
}

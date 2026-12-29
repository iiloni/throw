import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { SQLiteConnection } from '@capacitor-community/sqlite';
import type { BrowserWASQLiteDatabase } from '@tanstack/browser-db-sqlite-persistence';
import type {
  PersistedCollectionPersistence,
  PersistedTx,
  PersistenceAdapter,
} from '@tanstack/db-sqlite-persistence-core';
import {
  IndexedDBAdapter,
  type OnlineDetector,
  type StorageAdapter,
  WebOnlineDetector,
} from '@tanstack/offline-transactions';
import { deleteFiles } from './attachmentStore';
import { onServerBack, serverGivesRows } from './compatibility';
import { finishedWrites } from './finishedWrites';
import { isPast, type LogPosition, logPosition, mayHoldMovedOut, resumeState } from './shapeLog';
import type { GoesOn } from './signOutMark';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';
import type { SavedRows, TakenStore } from './takenWrites';

/**
 * The device's copy of one user's synced data, a SQLite database that collections persist
 * to. Each user gets their own, because Electric identifies a shape by its URL alone and
 * every user syncs the same URLs.
 */
export type LocalDatabase = {
  persistence: PersistedCollectionPersistence;
  rows: SavedRows;
  /** Settles as `work` on its rows does, or once the database has answered nothing for too long. */
  whileAnswering: (work: Promise<void>) => Promise<void>;
  /** Closes the database, and deletes it if the sign-out `goesOn`. The page must reload afterwards. */
  destroy: (goesOn: GoesOn) => Promise<void>;
};

const databaseName = (userId: string) => `throw-${userId}`;
export const outboxName = (userId: string) => `throw-outbox-${userId}`;

/**
 * Opens the user's database, or returns null when this device cannot keep one. `onUnread` is called
 * for a collection whose rows it then cannot read. That one has to start over, which it does as if
 * the device had none.
 */
export async function openLocalDatabase(
  userId: string,
  onUnread: (collectionId: string) => void = () => {},
): Promise<LocalDatabase | null> {
  try {
    const database = Capacitor.isNativePlatform()
      ? await openNativeDatabase(databaseName(userId), onUnread)
      : await openBrowserDatabase(databaseName(userId), onUnread);
    // Ask the browser not to evict the database under storage pressure. Installed PWAs are
    // usually granted this; elsewhere it is a hint.
    void navigator.storage?.persist?.().catch(() => false);
    return database;
  } catch (error) {
    // Without a database the app still works online, as it did before offline support.
    console.warn('Local storage is unavailable; nothing will be kept offline.', error);
    return null;
  }
}

export interface OutboxStorage extends StorageAdapter {
  /** Stores `entries` and deletes `keys`, or does neither. */
  replace: (entries: ReadonlyMap<string, string>, ...keys: string[]) => Promise<void>;
  /** The writes the server has taken, kept in the same store. Null where nothing is. */
  taken: Omit<TakenStore, 'take'> | null;
}

/** How the package names a queued write, and this app one that the server has taken. */
export const queuedKey = (id: string) => `tx:${id}`;
export const takenKey = (id: string) => `taken:${id}`;
const QUEUED = queuedKey('');
const TAKEN = takenKey('');

/**
 * Has the browser finish a transaction by itself. It otherwise ends one only after the page has heard
 * the last answer, and undoes it, with all that wait behind it, if the page goes away before that.
 * A page that is busy drawing a change hears late. Webviews from before 2019 cannot do this.
 */
const commitNow = ({ transaction }: IDBObjectStore) => transaction.commit?.();

/**
 * The package's adapter reports an outbox it cannot open as an empty one, and keeps a connection
 * the browser has closed. What waits in the outbox must not pass for sent, so this one opens it
 * again and then says that it failed.
 */
class IndexedDBOutbox extends IndexedDBAdapter implements OutboxStorage {
  /** Queued writes that have left. One stored again, with its rows corrected, would be resent. */
  private readonly gone = new Set<string>();
  /** Those this page has stored or read. */
  private readonly known = new Set<string>();
  /** Whether a sign-out has deleted it, also in another tab, and nothing has opened it since. */
  private isDeleted = false;

  constructor(
    name: string,
    store: string,
    private readonly isSigningOut: () => boolean,
    onDeleted: () => void,
    isGone: () => boolean,
  ) {
    super(name, store);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const waitForWrite = this['waitForWrite'].bind(this);
    // A change is on the screen by now, so a reload must not lose it.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['waitForWrite'] = (asked: IDBObjectStore, write: () => void) =>
      waitForWrite(asked, () => {
        write();
        commitNow(asked);
      });
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const open = this['openDB'].bind(this);
    // Another tab signing the account out deletes the outbox. A connection kept open would hold
    // that up, and with it every later opening of the outbox, until this tab closed: signing in
    // again would never finish loading, and what was queued here since would go with it.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['openDB'] = async () => {
      // Opening it would make it anew, and leave that on the device.
      if (this.isDeleted) {
        this.refuseWhileSigningOut();
        if (isGone()) throw new Error('This account has signed out.');
      }
      const db = await open();
      this.isDeleted = false;
      db.onversionchange = (event?: IDBVersionChangeEvent) => {
        db.close();
        // biome-ignore lint/complexity/useLiteralKeys: private.
        if (this['db'] === db) this['db'] = null;
        if (event?.newVersion !== null) return;
        this.isDeleted = true;
        onDeleted();
      };
      return db;
    };
  }

  override async get(key: string) {
    const value = (await this.read<string | undefined>((store) => store.get(key))) ?? null;
    if (value !== null) this.known.add(key);
    return value;
  }

  override keys() {
    return this.read((store) => store.getAllKeys() as IDBRequest<string[]>);
  }

  override async set(key: string, value: string) {
    // One it has already stays as it is. If this failed, the outbox would set no time for the next
    // try, and would still wait if the sign-out was cut short.
    if (this.isSigningOut() && this.known.has(key)) return;
    this.refuseWhileSigningOut();
    if (this.gone.has(key)) return;
    await super.set(key, value);
    this.known.add(key);
  }

  override async delete(key: string) {
    await this.letGo([key], async () => {
      // The package's own would say that it went well when the store cannot be opened.
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readwrite');
      // biome-ignore lint/complexity/useLiteralKeys: private.
      await this['waitForWrite'](store, () => store.delete(key));
    });
  }

  /** Notes that queued writes have left, from before `work` takes them out, unless it fails. */
  private async letGo(keys: readonly string[], work: () => Promise<void>) {
    const leaving = keys.filter((key) => key.startsWith(QUEUED) && !this.gone.has(key));
    for (const key of leaving) this.gone.add(key);
    try {
      await work();
    } catch (error) {
      // Still there. One that is not discarded after all is stored again as it changes.
      for (const key of leaving) this.gone.delete(key);
      throw error;
    }
  }

  readonly taken = {
    get: (id: string) => this.get(takenKey(id)),
    all: async () => {
      const keys = (await this.keys()).filter((key) => key.startsWith(TAKEN));
      const kept = await Promise.all(
        keys.map(async (key) => ({ id: key.slice(TAKEN.length), value: await this.get(key) })),
      );
      return kept.flatMap(({ id, value }) => (value === null ? [] : [{ id, value }]));
    },
    revise: (id: string, revise: (value: string) => string | null) =>
      this.revise(takenKey(id), revise),
    forget: (id: string, value?: string) =>
      this.revise(takenKey(id), (kept) => (value === undefined || kept === value ? null : kept)),
  };

  /**
   * Stores what `revise` makes of an entry, or deletes it for null. Not one that is not there.
   * One transaction could do this too, but it would wait for this page to hear what it read. A change
   * made meanwhile would wait behind it, in another tab as well, and be lost if its page went away.
   * So the two parts are committed as they are made, and a lock keeps other tabs out in between. Each
   * entry has its own, since a tab that is busy keeps it until it has heard both answers.
   */
  private async revise(key: string, revise: (value: string) => string | null) {
    const run = async () => {
      // Checked at each try, as `replace` does: to read a deleted outbox would make it anew too.
      const kept = await this.read<string | undefined>(
        (store) => store.get(key),
        () => this.refuseWhileSigningOut(),
      );
      if (kept === undefined) return;
      const next = revise(kept);
      if (next === null) await this.replace(new Map(), key);
      else if (next !== kept) await this.replace(new Map([[key, next]]));
    };
    // Without locks there is one page only, as in the app with live reload. A browser over plain HTTP
    // has none either, but keeps no rows there, and so no taken writes.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const name = `${this['dbName']}:${key}`;
    await (navigator.locks ? navigator.locks.request(name, run) : run());
  }

  /** The outbox may be deleted by then, and opening it again would make it anew. */
  private refuseWhileSigningOut() {
    if (this.isSigningOut()) throw new Error('This account is signing out.');
  }

  replace(entries: ReadonlyMap<string, string>, ...keys: string[]) {
    const attempt = async () => {
      // Each time: the sign-out may be why the first connection was closed.
      this.refuseWhileSigningOut();
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readwrite');
      // biome-ignore lint/complexity/useLiteralKeys: private.
      await this['waitForWrite'](store, () => {
        for (const [entry, value] of entries) if (!this.gone.has(entry)) store.put(value, entry);
        for (const key of keys) store.delete(key);
      });
    };
    return this.letGo(keys, () => this.again(attempt));
  }

  private read<T>(ask: (store: IDBObjectStore) => IDBRequest<T>, check = () => {}): Promise<T> {
    return this.again(async () => {
      check();
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readonly');
      const request = ask(store);
      // Changes wait for the reads before them.
      commitNow(store);
      return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    });
  }

  /** Makes a failed attempt once more, on a new connection. */
  private async again<T>(attempt: () => Promise<T>): Promise<T> {
    try {
      return await attempt();
    } catch {
      // biome-ignore lint/complexity/useLiteralKeys: private, as above.
      this['db']?.close();
      // biome-ignore lint/complexity/useLiteralKeys: private, as above.
      this['db'] = null;
      return attempt();
    }
  }
}

/**
 * Where the outbox of writes that have not reached the server is kept: IndexedDB, per user.
 * Signed out there is nothing to write, so it stays in memory. `onDeleted` is called when a sign-out
 * has deleted it, also in another tab: what this page still has of it is gone. `isGone` says whether
 * the account has left since, while a page of it is still open.
 */
export function createOutboxStorage(
  userId: string | null,
  isSigningOut = () => false,
  onDeleted = () => {},
  isGone = () => false,
): OutboxStorage {
  if (!userId) return new MemoryStorage();
  return new IndexedDBOutbox(outboxName(userId), 'transactions', isSigningOut, onDeleted, isGone);
}

/** Deletes an account's outbox and the files kept beside it. */
export function deleteOutbox(userId: string) {
  // Finishes once the outbox's connection closes, at the latest when the page reloads.
  indexedDB.deleteDatabase(outboxName(userId));
  deleteFiles(userId);
}

/**
 * The ids of the writes in an account's outbox that are not sent, read from its store without
 * starting it: for an account this page has not opened, or whose outbox another tab keeps. Rejects
 * when the store cannot be read, which is not the same as having nothing in it.
 */
export async function queuedWriteIds(userId: string): Promise<string[]> {
  // Before the outbox is read, or one that leaves it in between would count.
  const finished = await finishedWrites(outboxName(userId));
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(outboxName(userId));
    let missing = false;
    request.onupgradeneeded = (event) => {
      missing = event.oldVersion === 0;
      request.transaction?.abort();
    };
    request.onerror = () => (missing ? resolve([]) : reject(request.error));
    request.onsuccess = () => {
      const outbox = request.result;
      try {
        const store = outbox.transaction('transactions').objectStore('transactions');
        const keys = store.getAllKeys();
        // The tab that keeps the outbox may be waiting to store a change.
        commitNow(store);
        keys.onsuccess = () =>
          resolve(
            keys.result
              .map(String)
              // Not those the server has taken.
              .filter((key) => key.startsWith(QUEUED))
              .map((key) => key.slice(QUEUED.length))
              .filter((id) => !finished.has(id)),
          );
        keys.onerror = () => reject(keys.error);
      } catch (error) {
        reject(error);
      } finally {
        // Closing lets the read finish and releases the outbox for deletion.
        outbox.close();
      }
    };
  });
}

/** Deletes the database of an account this page has not opened: one that is not in use. */
export async function deleteLocalDatabase(userId: string, goesOn: GoesOn) {
  const name = databaseName(userId);
  if (Capacitor.isNativePlatform()) await removeNativeDatabase(name);
  else await removeBrowserDatabase(name, goesOn);
}

const browserFile = (name: string) => `${name}.sqlite`;

/**
 * The VFS keeps a database and its journals as files named after it. Rejects if any is left, as one
 * that a tab still has open is, once it has deleted what it can.
 */
async function removeBrowserDatabase(name: string, goesOn: GoesOn) {
  const root = await navigator.storage.getDirectory();
  const file = browserFile(name);
  const files: string[] = [];
  // With the dot, or an account whose id starts with this one's would lose its database.
  for await (const entryName of root.keys())
    if (entryName.startsWith(`${name}.`)) files.push(entryName);
  const errors: unknown[] = [];
  // The database sorts before its journals. While it is there they stay too: its account may sign
  // in again and open it, and one cut off in the middle of a save is broken without its journal.
  for (const entryName of files.sort()) {
    if (!(await goesOn())) return;
    try {
      await root.removeEntry(entryName, { recursive: true });
    } catch (error) {
      if (entryName === file) throw error;
      errors.push(error);
    }
  }
  if (errors.length > 0) throw errors[0];
}

/** Whether a database was not deleted because a tab, maybe one that is closing, has it open. */
export const isInUse = (error: unknown) =>
  error instanceof DOMException && error.name === 'NoModificationAllowedError';

class MemoryStorage implements OutboxStorage {
  readonly taken = null;
  private readonly entries = new Map<string, string>();
  get = async (key: string) => this.entries.get(key) ?? null;
  set = async (key: string, value: string) => void this.entries.set(key, value);
  delete = async (key: string) => void this.entries.delete(key);
  keys = async () => [...this.entries.keys()];
  clear = async () => this.entries.clear();
  replace = async (entries: ReadonlyMap<string, string>, ...keys: string[]) => {
    for (const [entry, value] of entries) this.entries.set(entry, value);
    for (const key of keys) this.entries.delete(key);
  };
}

/** How long a sign-out waits for the database to close, or on Android to be deleted. */
const CLOSE_MS = 5000;

/** How long a tab that starts waits for others. */
const TURN_MS = 3000;

/**
 * Starts SQLite workers one at a time. Each first removes the temporary directories (`.ahp-*`)
 * that closed tabs left, and when two list the same one the second to remove it fails, which
 * would leave its tab in memory only. The lock covers just that start, and every account's tabs,
 * since they share the directories.
 */
async function openInTurn(open: () => Promise<BrowserWASQLiteDatabase>) {
  const start = async () => {
    try {
      return await open();
    } catch (error) {
      // A tab of an older build takes no turn. The worker reports what the file system threw as
      // INTERNAL, without its name.
      if (!(error instanceof Error && 'code' in error && error.code === 'INTERNAL')) throw error;
      return open();
    }
  };
  if (!navigator.locks) return start();
  const signal = AbortSignal.timeout(TURN_MS);
  try {
    return await navigator.locks.request('throw:opfs-open', { signal }, start);
  } catch (error) {
    // A tab that is stuck must not keep this one from starting.
    if (signal.aborted && error === signal.reason) return start();
    throw error;
  }
}

/** Runs a collection's saves one at a time, in every page that has the database open. */
type SaveQueue = (collectionId: string, save: () => Promise<void>) => Promise<void>;

/** The collections of which this page has more than the device, by why. */
type Unsaved = {
  /** It streamed rows that were not saved, and may go on once they are. */
  behind: Set<string>;
  /** The device did not give its rows. The page has the server's, and saves none of them. */
  unread: Set<string>;
  /** When the database last answered. It does one thing at a time, for every collection. */
  answeredAt: number;
};

/** How long the database may answer nothing before a page stops counting on it. */
const READ_MS = 10_000;

/**
 * Calls back once the database has answered nothing for `READ_MS`, and after as long again if told
 * to go on. One that is busy with other collections is not silent: a cold start has some twenty of
 * them in line. Returns how to stop.
 */
function onSilence(unsaved: Unsaved, onSilent: (goOn: () => void) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = (ms = READ_MS) => {
    timer = setTimeout(() => {
      const left = unsaved.answeredAt + READ_MS - performance.now();
      if (left > 0) wait(left);
      else onSilent(wait);
    }, ms);
  };
  wait();
  return () => clearTimeout(timer);
}

/**
 * Settles as the read does, but rejects one of a silent database while the server can give the rows
 * of this collection instead. Offline, behind a proxy that refuses the tables, or with sync paused until an update or a
 * sign-in, the device's are all there is, so it waits on.
 */
function readOrGiveUp<T>(id: string, reading: Promise<T>, unsaved: Unsaved) {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const stop = onSilence(unsaved, (goOn) =>
      serverGivesRows(id).then((givesRows) => {
        // The server can take a while to say so, and the database may have answered meanwhile.
        const isSilent = performance.now() - unsaved.answeredAt >= READ_MS;
        if (givesRows && isSilent) reject(new Error('The database does not answer.'));
        else if (!settled) goOn();
      }),
    );
    reading.then(resolve, reject).finally(() => {
      unsaved.answeredAt = performance.now();
      settled = true;
      stop();
    });
  });
}

/** The save's metadata, with a log that was given up on still saying where the rows from it are. */
function keepPlace(
  { collectionMetadataMutations }: PersistedTx,
  savedAt: LogPosition | null,
): PersistedTx['collectionMetadataMutations'] {
  return collectionMetadataMutations?.map((mutation) =>
    mutation.type === 'set' && savedAt && resumeState([mutation])?.kind === 'reset'
      ? { ...mutation, value: { ...(mutation.value as object), savedAt } }
      : mutation,
  );
}

/**
 * Makes an adapter keep a collection's saved rows those of the offset saved with them, whichever
 * tabs save.
 * Every tab saves what it streams. Left to itself the package drops a save that another tab
 * numbered alike, and lets a slow tab put older rows back. The next offset saved would then
 * claim rows the device does not have, and Electric would never send them again.
 *
 * It relies on the collections syncing eagerly, so that every full snapshot truncates, and on each
 * save naming the offset of its own rows (`ShapeLogs.fetchFor`).
 */
function saveInOrder(
  adapter: PersistenceAdapter,
  inTurn: SaveQueue,
  unsaved: Unsaved,
  onUnread: (collectionId: string) => void,
) {
  const { behind, unread } = unsaved;
  const apply = adapter.applyCommittedTx.bind(adapter);
  const load = adapter.loadCollectionMetadata?.bind(adapter);
  const streamPosition = adapter.getStreamPosition?.bind(adapter);
  const loadRows = adapter.loadSubset.bind(adapter);
  /** Collections whose rows this page has read. */
  const read = new Set<string>();

  async function save(id: string, transaction: PersistedTx) {
    const next = resumeState(transaction.collectionMetadataMutations);
    const saved = next && resumeState(await load?.(id));
    // A page that starts over from a snapshot says so before it has one. The saved rows are still
    // those of their offset, so the next page can go on from there if this one closes first, as
    // can the tab that kept them up to date. If it cannot, it finds out as this one did
    // (`Stream.takeSnapshot`).
    if (
      next?.kind === 'reset' &&
      saved?.kind === 'resume' &&
      saved.requiresTagState !== false &&
      transaction.mutations.length === 0 &&
      !transaction.truncate
    )
      return;
    if (next?.kind === 'resume') {
      const sameLog = saved?.kind === 'resume' && saved.handle === next.handle;
      // This tab's changes would not take out what an older build left, and would vouch for it. A
      // snapshot does take it out, also one that finds nothing new.
      const isUnsure = mayHoldMovedOut(saved);
      const replaces = isUnsure && transaction.truncate && sameLog && next.offset === saved.offset;
      if (sameLog && !isPast(next.offset, saved.offset) && !replaces) {
        if (isUnsure) behind.add(id);
        else behind.delete(id);
        return;
      }
      if (!transaction.truncate && (!sameLog || isUnsure || behind.has(id))) {
        behind.add(id);
        return;
      }
    }
    const position = await streamPosition?.(id);
    await apply(id, {
      ...transaction,
      ...(position && {
        term: Math.max(position.latestTerm, 1),
        seq: position.latestSeq + 1,
        rowVersion: position.latestRowVersion + 1,
      }),
      ...(next?.kind === 'reset' &&
        !transaction.truncate && {
          collectionMetadataMutations: keepPlace(transaction, logPosition(saved)),
        }),
    });
    if (transaction.truncate) behind.delete(id);
  }

  adapter.applyCommittedTx = async (id, transaction) => {
    if (unread.has(id)) return;
    try {
      await inTurn(id, () => save(id, transaction));
      unsaved.answeredAt = performance.now();
    } catch (error) {
      // They are on screen all the same, and the next start streams them again.
      behind.add(id);
      console.warn('Could not keep rows on this device.', error);
    }
  };
  /** What a collection asks as it starts. Without the device it starts as on a new one. */
  async function start<T>(id: string, ask: () => Promise<T>, nothing: T) {
    if (unread.has(id)) return nothing;
    try {
      return await readOrGiveUp(id, ask(), unsaved);
    } catch (error) {
      giveUp(id, error);
      return nothing;
    }
  }
  function giveUp(id: string, error: unknown) {
    unread.add(id);
    console.warn(`This page takes all of ${id} from the server.`, error);
  }
  if (streamPosition)
    adapter.getStreamPosition = (id) =>
      start(id, () => streamPosition(id), { latestTerm: 0, latestSeq: 0, latestRowVersion: 0 });
  // Also asked as a collection starts again in an open page: it goes on from the saved offset
  // then, with nothing missing before it.
  if (load)
    adapter.loadCollectionMetadata = (id) => {
      const ask = async () => {
        let metadata: Awaited<ReturnType<typeof load>> = [];
        await inTurn(id, async () => {
          metadata = await load(id);
          behind.delete(id);
        });
        return metadata;
      };
      return start(id, ask, []);
    };
  adapter.loadSubset = async (id, ...asked) => {
    if (unread.has(id)) return [];
    if (read.has(id)) return loadRows(id, ...asked);
    try {
      const rows = await readOrGiveUp(id, loadRows(id, ...asked), unsaved);
      read.add(id);
      return rows;
    } catch (error) {
      // The stream goes on from the device's offset by now, which needs its rows.
      giveUp(id, error);
      onUnread(id);
      return [];
    }
  };

  /** How far along the log the collection's saved rows are. */
  return async (id: string) => logPosition(resumeState(await load?.(id)));
}

/** The collections' adapters, each made to save in order. The packages make one per schema version. */
function orderedAdapters(
  persistence: PersistedCollectionPersistence,
  inTurn: SaveQueue,
  onUnread: (collectionId: string) => void,
) {
  type Position = () => Promise<LogPosition | null>;
  const ordered = new Map<PersistenceAdapter, ReturnType<typeof saveInOrder>>();
  const positions = new Map<string, Position>();
  const unsaved: Unsaved = {
    behind: new Set(),
    unread: new Set(),
    answeredAt: Number.NEGATIVE_INFINITY,
  };
  const resolve = (
    options: Parameters<
      NonNullable<PersistedCollectionPersistence['resolvePersistenceForCollection']>
    >[0],
  ) => {
    const resolved = persistence.resolvePersistenceForCollection?.(options) ?? persistence;
    const { adapter } = resolved;
    const position = ordered.get(adapter) ?? saveInOrder(adapter, inTurn, unsaved, onUnread);
    ordered.set(adapter, position);
    positions.set(options.collectionId, () => position(options.collectionId));
    return resolved;
  };
  const rows: SavedRows = {
    savedPosition: async (id) => {
      if (unsaved.unread.has(id)) throw new Error(`The device did not give the rows of ${id}.`);
      const reading = positions.get(id)?.();
      return reading ? readOrGiveUp(id, reading, unsaved) : null;
    },
    isBehind: (id) => unsaved.behind.has(id) || unsaved.unread.has(id),
  };
  const whileAnswering = (work: Promise<void>) =>
    new Promise<void>((resolve, reject) => {
      const stop = onSilence(unsaved, () => {
        console.warn('This page goes on without a database that does not answer.');
        resolve();
      });
      work.then(resolve, reject).finally(stop);
    });
  return { resolve, rows, whileAnswering };
}

async function openBrowserDatabase(
  name: string,
  onUnread: (collectionId: string) => void,
): Promise<LocalDatabase> {
  const {
    BrowserCollectionCoordinator,
    createBrowserWASQLitePersistence,
    openBrowserWASQLiteOPFSDatabase,
  } = await import('@tanstack/browser-db-sqlite-persistence');
  const database = await openInTurn(() =>
    openBrowserWASQLiteOPFSDatabase({ databaseName: browserFile(name) }),
  );
  const persistence = createBrowserWASQLitePersistence({ database });
  type CoordinatorAdapter = NonNullable<
    ConstructorParameters<typeof BrowserCollectionCoordinator>[0]['adapter']
  >;
  const adapters = new Map<string, CoordinatorAdapter>();
  function adapterFor(collectionId: string) {
    const adapter = adapters.get(collectionId);
    if (!adapter) throw new Error(`No persistence adapter for ${collectionId}`);
    return adapter;
  }
  // The package otherwise gives the coordinator the last-created schema adapter, which
  // resets unrelated collections when their schema versions differ. Route by collection.
  const coordinator = new BrowserCollectionCoordinator({
    dbName: name,
    adapter: {
      loadSubset: (id, options, context) => adapterFor(id).loadSubset(id, options, context),
      applyCommittedTx: (id, transaction) => adapterFor(id).applyCommittedTx(id, transaction),
      ensureIndex: (id, signature, spec) => adapterFor(id).ensureIndex(id, signature, spec),
      getStreamPosition: async (id) =>
        (await adapterFor(id).getStreamPosition?.(id)) ?? {
          latestTerm: 0,
          latestSeq: 0,
          latestRowVersion: 0,
        },
      pullSince: async (id, version) =>
        (await adapterFor(id).pullSince?.(id, version)) ?? {
          latestRowVersion: 0,
          requiresFullReload: true,
        },
    },
  });
  // Every tab follows the server's rows by itself. Told what another tab saved, it would put
  // older rows over newer ones, and it could not tell which of its rows are newer than a change
  // it sent. A tab on an older build still tells, so what comes in is ignored too.
  coordinator.publish = () => {};
  const subscribe = coordinator.subscribe.bind(coordinator);
  coordinator.subscribe = (collectionId) => subscribe(collectionId, () => {});
  let letGo = () => {};
  const closed = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  /**
   * What closing the database cuts off never ends. It gives up its turn all the same, or a tab that is
   * stuck after that would keep the collection from the account's next session.
   */
  const inTurn: SaveQueue = (id, save) =>
    new Promise((resolve, reject) => {
      const work = () => {
        const saving = save();
        saving.then(resolve, reject);
        return Promise.race([saving, closed]);
      };
      navigator.locks.request(`${name}:${id}:save`, work).catch(reject);
    });
  const { resolve, ...device } = orderedAdapters(persistence, inTurn, onUnread);
  return {
    persistence: {
      ...persistence,
      coordinator,
      resolvePersistenceForCollection: (options) => {
        const resolved = resolve(options);
        adapters.set(options.collectionId, resolved.adapter);
        return { ...resolved, coordinator };
      },
    },
    ...device,
    destroy: async (goesOn) => {
      coordinator.dispose();
      // One that does not answer would keep the account from ever leaving. Its files cannot be
      // deleted then, which the next start does (`finishSignOuts`).
      await Promise.race([
        // Only then can this page save nothing more, also if closing failed: its worker has ended.
        Promise.resolve(database.close?.()).finally(letGo),
        new Promise((resolve) => setTimeout(resolve, CLOSE_MS)),
      ]);
      await removeBrowserDatabase(name, goesOn);
    },
  };
}

let connections: Promise<SQLiteConnection> | null = null;

/**
 * The page's connections to the app's databases. One object for the whole page: a second knows
 * none of the first's connections, and its check would close them.
 */
function nativeConnections() {
  connections ??= (async () => {
    const { CapacitorSQLite, SQLiteConnection } = await import('@capacitor-community/sqlite');
    const sqlite = new SQLiteConnection(CapacitorSQLite);
    // Native connections outlive a page load, and so does a transaction that the earlier page left
    // half done. Closing its connection would keep that open, and the database locked until the
    // app's process ends. Rejects for a database without a connection, and where there is none.
    const { values = [] } = await CapacitorSQLite.getDatabaseList().catch(() => ({ values: [] }));
    await Promise.allSettled(
      values.map((file) =>
        CapacitorSQLite.rollbackTransaction({ database: String(file).replace(/SQLite\.db$/, '') }),
      ),
    );
    await sqlite.checkConnectionsConsistency();
    return sqlite;
  })();
  // Rejects for whoever is waiting; the next one to ask tries again.
  connections.catch(() => {
    connections = null;
  });
  return connections;
}

async function openNativeConnection(name: string) {
  const sqlite = await nativeConnections();
  const connection = (await sqlite.isConnection(name, false)).result
    ? await sqlite.retrieveConnection(name, false)
    : await sqlite.createConnection(name, false, 'no-encryption', 1, false);
  if (!(await connection.isDBOpen()).result) await connection.open();
  return connection;
}

async function deleteNativeDatabase(name: string) {
  const sqlite = await nativeConnections();
  // Opening one that is gone would make it. Every start asks about signed-out accounts.
  const connected = (await sqlite.isConnection(name, false)).result;
  if (!connected && !(await sqlite.isDatabase(name)).result) return;
  const connection = await openNativeConnection(name);
  await connection.delete();
  await sqlite.closeConnection(name, false);
}

/**
 * Deletes a database, open or not. Gives up on one that does not answer, which would keep the
 * account from ever leaving: the next start tries again (`finishSignOuts`).
 */
function removeNativeDatabase(name: string) {
  return Promise.race([
    deleteNativeDatabase(name),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('The database did not answer.')), CLOSE_MS),
    ),
  ]);
}

async function openNativeDatabase(
  name: string,
  onUnread: (collectionId: string) => void,
): Promise<LocalDatabase> {
  const { createCapacitorSQLitePersistence } = await import(
    '@tanstack/capacitor-db-sqlite-persistence'
  );
  const database = await openNativeConnection(name);
  const persistence = createCapacitorSQLitePersistence({ database });
  // The app is one page, so saves only wait for one another here. Live reload serves it from an
  // origin without Web Locks.
  const saving = new Map<string, Promise<void>>();
  const inTurn: SaveQueue = (id, save) => {
    const saved = (saving.get(id) ?? Promise.resolve()).then(save, save);
    saving.set(id, saved);
    return saved;
  };
  const { resolve, ...device } = orderedAdapters(persistence, inTurn, onUnread);
  return {
    persistence: { ...persistence, resolvePersistenceForCollection: resolve },
    ...device,
    destroy: () => removeNativeDatabase(name),
  };
}

/**
 * Whether the device has a network connection. The Android app asks the OS through the
 * Network plugin rather than trusting the WebView's `navigator.onLine`.
 */
export function createOnlineDetector(): OnlineDetector & {
  isConnected: () => boolean;
  /** As `subscribe`, but not when only the outbox is woken, as it is when the server is back. */
  onConnection: (listener: () => void) => () => void;
  /** Has the outbox send at once what waits for its next try, by then up to 78 seconds away. */
  wakeOutbox: () => void;
} {
  const network = Capacitor.isNativePlatform()
    ? new NativeOnlineDetector()
    : new WebOnlineDetector();
  let blocked = Boolean(getSyncStatus().incompatibility);
  const unsubscribe = subscribeToSyncStatus(() => {
    const next = Boolean(getSyncStatus().incompatibility);
    if (next === blocked) return;
    blocked = next;
    network.notifyOnline();
  });
  let onlyOutbox = false;
  const wakeOutbox = () => {
    onlyOutbox = true;
    network.notifyOnline();
    onlyOutbox = false;
  };
  const stopListening = onServerBack(wakeOutbox);
  return {
    isOnline: () => network.isOnline() && !blocked,
    isConnected: () => network.isOnline(),
    subscribe: (listener) => network.subscribe(listener),
    onConnection: (listener) =>
      network.subscribe(() => {
        if (!onlyOutbox) listener();
      }),
    wakeOutbox,
    notifyOnline: () => network.notifyOnline(),
    dispose: () => {
      unsubscribe();
      stopListening();
      network.dispose();
    },
  };
}

class NativeOnlineDetector extends WebOnlineDetector {
  private connected = navigator.onLine;

  constructor() {
    super();
    void Network.getStatus().then((status) => this.update(status.connected));
    void Network.addListener('networkStatusChange', (status) => this.update(status.connected));
  }

  private update(connected: boolean) {
    if (connected === this.connected) return;
    this.connected = connected;
    // Listeners check `isOnline`, so telling them about a lost connection is harmless.
    this.notifyOnline();
  }

  override isOnline() {
    return this.connected;
  }
}

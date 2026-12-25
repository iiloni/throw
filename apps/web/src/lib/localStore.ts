import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type { BrowserWASQLiteDatabase } from '@tanstack/browser-db-sqlite-persistence';
import type { PersistedCollectionPersistence } from '@tanstack/db-sqlite-persistence-core';
import {
  IndexedDBAdapter,
  type OnlineDetector,
  type StorageAdapter,
  WebOnlineDetector,
} from '@tanstack/offline-transactions';
import { getSyncStatus, subscribeToSyncStatus } from './syncStatus';

/**
 * The device's copy of one user's synced data, a SQLite database that collections persist
 * to. Each user gets their own, because Electric identifies a shape by its URL alone and
 * every user syncs the same URLs.
 */
export type LocalDatabase = {
  persistence: PersistedCollectionPersistence;
  /** Closes and deletes the database. The page must reload afterwards. */
  destroy: () => Promise<void>;
};

const databaseName = (userId: string) => `throw-${userId}`;
const outboxName = (userId: string) => `throw-outbox-${userId}`;

/** Opens the user's database, or returns null when this device cannot keep one. */
export async function openLocalDatabase(userId: string): Promise<LocalDatabase | null> {
  try {
    const database = Capacitor.isNativePlatform()
      ? await openNativeDatabase(databaseName(userId))
      : await openBrowserDatabase(databaseName(userId));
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
  /** Stores `entries` and deletes `key`, or does neither. */
  replace: (entries: ReadonlyMap<string, string>, key: string) => Promise<void>;
}

/**
 * The package's adapter reports an outbox it cannot open as an empty one, and keeps a connection
 * the browser has closed. What waits in the outbox must not pass for sent, so this one opens it
 * again and then says that it failed.
 */
class IndexedDBOutbox extends IndexedDBAdapter implements OutboxStorage {
  constructor(name: string, store: string) {
    super(name, store);
    // biome-ignore lint/complexity/useLiteralKeys: private.
    const open = this['openDB'].bind(this);
    // Another tab signing the account out deletes the outbox. A connection kept open would hold
    // that up, and with it every later opening of the outbox, until this tab closed: signing in
    // again would never finish loading, and what was queued here since would go with it.
    // biome-ignore lint/complexity/useLiteralKeys: private.
    this['openDB'] = async () => {
      const db = await open();
      db.onversionchange = () => {
        db.close();
        // biome-ignore lint/complexity/useLiteralKeys: private.
        if (this['db'] === db) this['db'] = null;
      };
      return db;
    };
  }

  override async get(key: string) {
    return (await this.read<string | undefined>((store) => store.get(key))) ?? null;
  }

  override keys() {
    return this.read((store) => store.getAllKeys() as IDBRequest<string[]>);
  }

  replace(entries: ReadonlyMap<string, string>, key: string) {
    return this.again(async () => {
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const store = await this['getStore']('readwrite');
      // biome-ignore lint/complexity/useLiteralKeys: private.
      await this['waitForWrite'](store, () => {
        for (const [entry, value] of entries) store.put(value, entry);
        store.delete(key);
      });
    });
  }

  private read<T>(ask: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    return this.again(async () => {
      // biome-ignore lint/complexity/useLiteralKeys: private.
      const request = ask(await this['getStore']('readonly'));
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
 * Signed out there is nothing to write, so it stays in memory.
 */
export function createOutboxStorage(userId: string | null): OutboxStorage {
  return userId ? new IndexedDBOutbox(outboxName(userId), 'transactions') : new MemoryStorage();
}

export function deleteOutbox(userId: string) {
  // Finishes once the outbox's connection closes, at the latest when the page reloads.
  indexedDB.deleteDatabase(outboxName(userId));
}

/**
 * The ids of the writes in an account's outbox, read from its store without starting it: for
 * an account this page has not opened, or whose outbox another tab keeps. Rejects when the
 * store cannot be read, which is not the same as having nothing in it.
 */
export function queuedWriteIds(userId: string): Promise<string[]> {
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
        const keys = outbox.transaction('transactions').objectStore('transactions').getAllKeys();
        // The package keeps each write under `tx:<id>`.
        keys.onsuccess = () => resolve(keys.result.map((key) => String(key).replace(/^tx:/, '')));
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
export async function deleteLocalDatabase(userId: string) {
  const name = databaseName(userId);
  if (Capacitor.isNativePlatform()) await (await openNativeDatabase(name)).destroy();
  else await removeBrowserDatabase(name);
}

/** The VFS keeps a database and its journals as files named after it. */
async function removeBrowserDatabase(name: string) {
  const root = await navigator.storage.getDirectory();
  for await (const entryName of root.keys()) {
    if (entryName.startsWith(name)) await root.removeEntry(entryName, { recursive: true });
  }
}

class MemoryStorage implements OutboxStorage {
  private readonly entries = new Map<string, string>();
  get = async (key: string) => this.entries.get(key) ?? null;
  set = async (key: string, value: string) => void this.entries.set(key, value);
  delete = async (key: string) => void this.entries.delete(key);
  keys = async () => [...this.entries.keys()];
  clear = async () => this.entries.clear();
  replace = async (entries: ReadonlyMap<string, string>, key: string) => {
    for (const [entry, value] of entries) this.entries.set(entry, value);
    this.entries.delete(key);
  };
}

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

async function openBrowserDatabase(name: string): Promise<LocalDatabase> {
  const {
    BrowserCollectionCoordinator,
    createBrowserWASQLitePersistence,
    openBrowserWASQLiteOPFSDatabase,
  } = await import('@tanstack/browser-db-sqlite-persistence');
  const database = await openInTurn(() =>
    openBrowserWASQLiteOPFSDatabase({ databaseName: `${name}.sqlite` }),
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
  // Tabs share the database: one leader writes to it and relays changes to the others.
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
  return {
    persistence: {
      ...persistence,
      coordinator,
      resolvePersistenceForCollection: (options) => {
        const resolved = persistence.resolvePersistenceForCollection?.(options) ?? persistence;
        adapters.set(options.collectionId, resolved.adapter);
        return { ...resolved, coordinator };
      },
    },
    destroy: async () => {
      coordinator.dispose();
      await database.close?.();
      await removeBrowserDatabase(name);
    },
  };
}

async function openNativeDatabase(name: string): Promise<LocalDatabase> {
  const [{ CapacitorSQLite, SQLiteConnection }, { createCapacitorSQLitePersistence }] =
    await Promise.all([
      import('@capacitor-community/sqlite'),
      import('@tanstack/capacitor-db-sqlite-persistence'),
    ]);
  const sqlite = new SQLiteConnection(CapacitorSQLite);
  // Live reload re-runs this module while the native connection stays open.
  const consistent = (await sqlite.checkConnectionsConsistency()).result;
  const existing = consistent && (await sqlite.isConnection(name, false)).result;
  const connection = existing
    ? await sqlite.retrieveConnection(name, false)
    : await sqlite.createConnection(name, false, 'no-encryption', 1, false);
  if (!(await connection.isDBOpen()).result) await connection.open();
  return {
    persistence: createCapacitorSQLitePersistence({ database: connection }),
    destroy: async () => {
      await connection.delete();
      await sqlite.closeConnection(name, false);
    },
  };
}

/**
 * Whether the device has a network connection. The Android app asks the OS through the
 * Network plugin rather than trusting the WebView's `navigator.onLine`.
 */
export function createOnlineDetector(): OnlineDetector & { isConnected: () => boolean } {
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
  return {
    isOnline: () => network.isOnline() && !blocked,
    isConnected: () => network.isOnline(),
    subscribe: (listener) => network.subscribe(listener),
    notifyOnline: () => network.notifyOnline(),
    dispose: () => {
      unsubscribe();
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

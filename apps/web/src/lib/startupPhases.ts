import type {
  PersistedCollectionPersistence,
  PersistedSyncWrappedOptions,
  PersistenceAdapter,
} from '@tanstack/db-sqlite-persistence-core';

/**
 * The collections a board paints from, read from the device first on a cold start (THR-214).
 * Workspaces and projects lead: the shell needs them before it can pick a board.
 */
export const CRITICAL_COLLECTIONS = [
  'workspaces',
  'projects',
  'statuses',
  'tasks',
  'tags',
  'task-tags',
  'task-relations',
] as const;

/**
 * How long remote sync and the other collections wait for the critical rows at most. It only
 * matters if a local read never settles: they normally take well under a second.
 */
export const LOCAL_ROWS_TIMEOUT_MS = 10_000;

type SyncConfig<T extends object, TKey extends string | number> = PersistedSyncWrappedOptions<
  T,
  TKey
>['sync'];

/** The adapter calls a deferred collection holds back until the critical rows are in. */
const deferredCalls = [
  'loadSubset',
  'applyCommittedTx',
  'loadCollectionMetadata',
  'scanRows',
  'ensureIndex',
  'markIndexRemoved',
  'getStreamPosition',
  'pullSince',
] as const;

/**
 * Orders a cold start. A device's SQLite runs one statement at a time for every collection
 * (Capacitor's driver keeps a single queue), so the critical collections read their rows
 * first, while Electric's catch-up waits (`waitForRemoteSync`) and the other collections'
 * reads queue behind them. Once the critical rows are on screen, or after
 * `LOCAL_ROWS_TIMEOUT_MS`, both go ahead.
 */
export function createStartupPhases() {
  const loaded = new Set<string>();
  const ready = new Set<string>();
  const listeners = new Set<() => void>();
  let released = false;
  let release = () => {};
  let begin = () => {};
  // The wait's clock starts with the collections, not when this module loads: opening the
  // device's database comes between, and can take a while on a cold Android start.
  const begun = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const remoteSync = new Promise<void>((resolve) => {
    release = () => {
      released = true;
      resolve();
    };
  });

  const markReady = (id: string) => {
    if (ready.has(id)) return;
    ready.add(id);
    for (const listener of listeners) listener();
  };

  /**
   * Resolves once every one of `ids` has its local rows in its collection, or `timeoutMs`
   * after the collections began starting (`beginStartup`).
   */
  function whenReady(ids: readonly string[], timeoutMs = LOCAL_ROWS_TIMEOUT_MS) {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let done = false;
      const check = () => {
        if (!ids.every((id) => ready.has(id))) return;
        finish();
      };
      const finish = () => {
        done = true;
        clearTimeout(timer);
        listeners.delete(check);
        resolve();
      };
      void begun.then(() => {
        if (!done) timer = setTimeout(finish, timeoutMs);
      });
      listeners.add(check);
      check();
    });
  }

  const criticalRows = whenReady(CRITICAL_COLLECTIONS);

  /** Notes when the collection's stored rows have been read, and holds a deferred one back. */
  function wrapAdapter(adapter: PersistenceAdapter, id: string, deferred: boolean) {
    const loadSubset: PersistenceAdapter['loadSubset'] = async (...args) => {
      if (deferred) await criticalRows;
      try {
        const rows = await adapter.loadSubset(...args);
        loaded.add(id);
        return rows;
      } catch (error) {
        // Nothing local to show, and nothing to wait for.
        markReady(id);
        throw error;
      }
    };
    return new Proxy(adapter, {
      get(target, property) {
        if (property === 'loadSubset') return loadSubset;
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (deferred && (deferredCalls as readonly PropertyKey[]).includes(property))
          return async (...args: unknown[]) => {
            await criticalRows;
            return value.apply(target, args);
          };
        return value.bind(target);
      },
    });
  }

  return {
    /** Every critical collection's local rows are in, or the wait timed out. */
    criticalRows,
    whenReady,

    /** The collections are starting: the wait for their local rows is timed from here. */
    beginStartup: () => begin(),

    /** Whether each collection has committed the rows it read from the device. */
    isReady: (ids: readonly string[]) => ids.every((id) => ready.has(id)),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** Lets remote sync start: once the critical rows are in, or at once without a database. */
    releaseRemoteSync: () => release(),

    /** Holds a shape request until remote sync is released, or rejects when it is aborted. */
    waitForRemoteSync(signal?: AbortSignal | null): Promise<void> {
      if (released) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal?.reason);
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        void remoteSync.then(() => {
          signal?.removeEventListener('abort', abort);
          resolve();
        });
      });
    },

    /**
     * The collection's persistence, noting when its stored rows have been read. A `deferred`
     * collection reads and writes the device only after the critical rows are in, whoever
     * starts it.
     */
    persistenceFor(
      persistence: PersistedCollectionPersistence,
      id: string,
      deferred: boolean,
    ): PersistedCollectionPersistence {
      const wrap = (resolved: PersistedCollectionPersistence) => ({
        ...resolved,
        adapter: wrapAdapter(resolved.adapter, id, deferred),
      });
      return {
        ...wrap(persistence),
        resolvePersistenceForCollection: (options) =>
          wrap(
            persistence.resolvePersistenceForCollection?.(options) ??
              persistence.resolvePersistenceForMode?.(options.mode) ??
              persistence,
          ),
      };
    },

    /**
     * Marks the collection ready at its first commit after its stored rows were read: the one
     * that hydrates them, empty for an empty table. The metadata snapshot it commits before
     * that, and Electric's changes, do not count.
     */
    trackSync<T extends object, TKey extends string | number>(
      config: SyncConfig<T, TKey>,
    ): SyncConfig<T, TKey> {
      return {
        ...config,
        sync: (params) => {
          const id = params.collection.id;
          return config.sync({
            ...params,
            commit: (signal) => {
              const hydrated = loaded.has(id);
              const committed = params.commit(signal);
              if (!hydrated || ready.has(id)) return committed;
              if (committed === true) markReady(id);
              else
                void committed.then(
                  () => markReady(id),
                  () => markReady(id),
                );
              return committed;
            },
          });
        },
      };
    },
  };
}

export type StartupPhases = ReturnType<typeof createStartupPhases>;

/** This page's cold start. `collections.ts` drives it; shape requests wait on it. */
export const startupPhases = createStartupPhases();

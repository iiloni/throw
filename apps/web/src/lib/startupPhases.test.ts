import {
  createSQLiteCorePersistenceAdapter,
  type PersistedCollectionPersistence,
  type PersistenceAdapter,
  persistedCollectionOptions,
} from '@tanstack/db-sqlite-persistence-core';
import { createCollection } from '@tanstack/react-db';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqliteDriver } from '@/test/sqliteDriver';
import { CRITICAL_COLLECTIONS, createStartupPhases, LOCAL_ROWS_TIMEOUT_MS } from './startupPhases';

type Row = { id: string; title: string };

afterEach(() => vi.useRealTimers());

/** A device database holding `rows` for each collection, read through the real adapter. */
async function deviceWith(rows: Record<string, Row[]>) {
  const { driver, statements } = sqliteDriver();
  const adapter = createSQLiteCorePersistenceAdapter({ driver, schemaVersion: 1 });
  for (const [id, stored] of Object.entries(rows))
    await adapter.applyCommittedTx(id, {
      txId: `seed-${id}`,
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: stored.map((row) => ({ type: 'insert', key: row.id, value: row })),
      collectionMetadataMutations: [
        { type: 'set', key: 'electric:resume', value: { offset: '1' } },
      ],
    });
  const persistence: PersistedCollectionPersistence = { adapter };
  return { adapter, persistence, statements };
}

/** An offline collection over the device's rows: its remote sync never sends anything. */
function offlineCollection(
  phases: ReturnType<typeof createStartupPhases>,
  persistence: PersistedCollectionPersistence,
  id: string,
  deferred = false,
) {
  const options = persistedCollectionOptions<Row, string>({
    id,
    getKey: (row) => row.id,
    sync: { sync: () => {} },
    persistence: phases.persistenceFor(persistence, id, deferred),
    schemaVersion: 1,
  });
  return createCollection({ ...options, sync: phases.trackSync(options.sync) });
}

describe('local rows ready', () => {
  it('waits for the stored rows, not the metadata committed before them', async () => {
    const rows = Array.from({ length: 40 }, (_, n) => ({ id: `t${n}`, title: `Task ${n}` }));
    const { persistence } = await deviceWith({ tasks: rows });
    const phases = createStartupPhases();
    const collection = offlineCollection(phases, persistence, 'tasks');
    const sizeWhenReady = new Promise<number>((resolve) =>
      phases.subscribe(() => {
        if (phases.isReady(['tasks'])) resolve(collection.size);
      }),
    );
    collection.startSyncImmediate();
    expect(phases.isReady(['tasks'])).toBe(false);
    expect(await sizeWhenReady).toBe(rows.length);
  });

  it('marks an empty table ready once it has been read', async () => {
    const { persistence } = await deviceWith({});
    const phases = createStartupPhases();
    const collection = offlineCollection(phases, persistence, 'projects');
    collection.startSyncImmediate();
    await vi.waitFor(() => expect(phases.isReady(['projects'])).toBe(true));
    expect(collection.size).toBe(0);
  });

  it('ignores commits before the stored rows are read', () => {
    const phases = createStartupPhases();
    let commit = (): unknown => undefined;
    const sync = phases.trackSync({
      sync: (params) => {
        commit = () => params.commit();
      },
    });
    sync.sync({
      collection: { id: 'workspaces' },
      begin: () => {},
      write: () => {},
      commit: () => true,
      markReady: () => {},
      truncate: () => {},
    } as unknown as Parameters<typeof sync.sync>[0]);
    // The metadata snapshot `ensureStartupMetadataLoaded` commits first.
    commit();
    expect(phases.isReady(['workspaces'])).toBe(false);
  });

  it('stops waiting on a collection whose stored rows cannot be read', async () => {
    const phases = createStartupPhases();
    const failing = {
      loadSubset: async () => {
        throw new Error('disk I/O error');
      },
      applyCommittedTx: async () => {},
      ensureIndex: async () => {},
    } satisfies PersistenceAdapter;
    const { adapter } = phases.persistenceFor({ adapter: failing }, 'tasks', false);
    await expect(adapter.loadSubset('tasks', {})).rejects.toThrow('disk I/O error');
    expect(phases.isReady(['tasks'])).toBe(true);
  });
});

describe('startup order', () => {
  it('reads the critical collections first, then the rest, then lets Electric catch up', async () => {
    const seeded = Object.fromEntries(
      [...CRITICAL_COLLECTIONS, 'comments'].map((id) => [id, [{ id: `${id}-1`, title: id }]]),
    );
    const { adapter } = await deviceWith(seeded);
    const order: string[] = [];
    const recording = new Proxy(adapter, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== 'function') return value;
        if (property !== 'loadSubset') return value.bind(target);
        return (...args: Parameters<PersistenceAdapter['loadSubset']>) => {
          order.push(args[0]);
          return target.loadSubset(...args);
        };
      },
    });
    const persistence: PersistedCollectionPersistence = { adapter: recording };

    const phases = createStartupPhases();
    phases.beginStartup();
    let remote = false;
    void phases.waitForRemoteSync().then(() => (remote = true));
    // A background collection is read first if anything shows it, yet still waits its turn.
    const comments = offlineCollection(phases, persistence, 'comments', true);
    comments.startSyncImmediate();
    const critical = CRITICAL_COLLECTIONS.map((id) => offlineCollection(phases, persistence, id));
    for (const collection of critical) collection.startSyncImmediate();

    await phases.criticalRows;
    expect(phases.isReady(CRITICAL_COLLECTIONS)).toBe(true);
    expect(remote).toBe(false);
    expect(comments.size).toBe(0);
    phases.releaseRemoteSync();
    await vi.waitFor(() => expect(comments.size).toBe(1));
    expect(remote).toBe(true);
    expect(order.at(-1)).toBe('comments');
    expect(new Set(order.slice(0, -1))).toEqual(new Set(CRITICAL_COLLECTIONS));
  });

  it('goes ahead without the critical rows once the wait times out', async () => {
    vi.useFakeTimers();
    const phases = createStartupPhases();
    let done = false;
    void phases.criticalRows.then(() => (done = true));
    // Opening the device's database first does not count against the wait.
    await vi.advanceTimersByTimeAsync(LOCAL_ROWS_TIMEOUT_MS * 2);
    expect(done).toBe(false);
    phases.beginStartup();
    await vi.advanceTimersByTimeAsync(LOCAL_ROWS_TIMEOUT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });
});

describe('remote sync gate', () => {
  it('holds shape requests until released, then lets every later one through at once', async () => {
    const phases = createStartupPhases();
    let passed = false;
    const waiting = phases.waitForRemoteSync(new AbortController().signal).then(() => {
      passed = true;
    });
    await Promise.resolve();
    expect(passed).toBe(false);
    phases.releaseRemoteSync();
    await waiting;
    expect(passed).toBe(true);
    await expect(phases.waitForRemoteSync()).resolves.toBeUndefined();
  });

  it('gives up a held request when its stream aborts it', async () => {
    const phases = createStartupPhases();
    const controller = new AbortController();
    const waiting = phases.waitForRemoteSync(controller.signal);
    controller.abort(new DOMException('Stream closed', 'AbortError'));
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    // Already aborted: it never waits.
    await expect(phases.waitForRemoteSync(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

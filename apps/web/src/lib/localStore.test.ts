import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createOutboxStorage, openLocalDatabase, queuedWriteIds } from './localStore';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

afterEach(() => vi.restoreAllMocks());

it('resyncs an upgraded collection without resetting other collections during leadership', async () => {
  const sqlite = new DatabaseSync(':memory:');
  mocks.open.mockResolvedValue({
    execute: async <T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> => {
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      } catch (error) {
        // The real OPFS worker serializes SQLite errors and creates an Error in this realm.
        throw new Error(String(error));
      }
    },
    close: () => sqlite.close(),
  });
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_name: string, _options: unknown, callback: () => Promise<void>) => callback(),
    },
  });
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({ keys: async function* () {} }) },
  });
  const local = await openLocalDatabase('schema-routing-test');
  expect(local).not.toBeNull();
  if (!local) throw new Error('Database failed to open');
  try {
    const resolve = local.persistence.resolvePersistenceForCollection;
    if (!resolve) throw new Error('Missing collection resolver');
    const workspaces = resolve({
      collectionId: 'workspaces',
      mode: 'sync-present',
      schemaVersion: 1,
    });
    const oldProjects = resolve({
      collectionId: 'projects',
      mode: 'sync-present',
      schemaVersion: 1,
    });
    await oldProjects.adapter.applyCommittedTx('projects', {
      txId: 'old-projects-note',
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: 'insert', key: 'projects', value: { id: 'projects' } }],
      collectionMetadataMutations: [
        { type: 'set', key: 'electric:resume', value: { handle: 'old-shape', offset: '0_inf' } },
      ],
    });
    const projects = resolve({
      collectionId: 'projects',
      mode: 'sync-present',
      schemaVersion: 2,
    });
    await workspaces.adapter.applyCommittedTx('workspaces', {
      txId: 'saved-note',
      term: 1,
      seq: 1,
      rowVersion: 1,
      mutations: [{ type: 'insert', key: 'note', value: { id: 'note', text: 'Keep offline' } }],
    });
    await projects.adapter.getStreamPosition?.('projects');
    expect(await projects.adapter.loadCollectionMetadata?.('projects')).toEqual([]);
    expect(await projects.adapter.scanRows?.('projects')).toEqual([]);

    // Leadership reads the stream position through the coordinator, rather than the
    // collection's direct adapter. The previous wiring used projects' version here.
    workspaces.coordinator?.subscribe('workspaces', () => {});
    projects.coordinator?.subscribe('projects', () => {});
    await vi.waitFor(() => {
      expect(workspaces.coordinator?.isLeader('workspaces')).toBe(true);
      expect(projects.coordinator?.isLeader('projects')).toBe(true);
    });
    expect(await workspaces.adapter.scanRows?.('workspaces')).toEqual([
      expect.objectContaining({ key: 'note', value: { id: 'note', text: 'Keep offline' } }),
    ]);
    expect(
      sqlite
        .prepare(
          'SELECT collection_id, schema_version FROM collection_registry ORDER BY collection_id',
        )
        .all(),
    ).toEqual([
      { collection_id: 'projects', schema_version: 2 },
      { collection_id: 'workspaces', schema_version: 1 },
    ]);
  } finally {
    await local.destroy();
  }
});

it('rejects rather than listing no writes when its transactions store cannot be read', async () => {
  const close = vi.fn();
  const failure = new Error('Store unavailable');
  const request = {
    onsuccess: () => {},
    result: {
      close,
      transaction: () => {
        throw failure;
      },
    },
  };
  vi.stubGlobal('indexedDB', { open: () => request });
  try {
    const ids = queuedWriteIds('unreadable');
    request.onsuccess();
    await expect(ids).rejects.toBe(failure);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('reading the outbox', () => {
  /** An IndexedDB whose connections the browser closes: the first `broken` of them. */
  function stubConnections(broken: number) {
    let opened = 0;
    const answer = <T>(result: T) => {
      const request = { result, onsuccess: () => {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const closed = opened++ < broken;
        return answer({
          close: () => {},
          transaction: () => {
            if (closed) throw new DOMException('The connection is closing.', 'InvalidStateError');
            const store = { getAllKeys: () => answer(['tx:1']), get: () => answer('write') };
            return { objectStore: () => store };
          },
        });
      },
    });
  }
  afterEach(() => vi.unstubAllGlobals());

  it('lists the writes waiting in it by their ids', async () => {
    stubConnections(0);
    expect(await queuedWriteIds('user-1')).toEqual(['1']);
  });

  it('opens it again when the browser has closed its connection', async () => {
    stubConnections(1);
    const outbox = createOutboxStorage('user-1');
    expect(await outbox.keys()).toEqual(['tx:1']);
    expect(await outbox.get('tx:1')).toBe('write');
  });

  it('never reports one it cannot read as empty', async () => {
    stubConnections(Number.POSITIVE_INFINITY);
    const outbox = createOutboxStorage('user-1');
    await expect(outbox.keys()).rejects.toThrow('The connection is closing.');
    await expect(outbox.get('tx:1')).rejects.toThrow('The connection is closing.');
  });
});

it('stores corrected writes and removes the refused one in one transaction', async () => {
  const asked: unknown[][] = [];
  const transactions: { oncomplete: () => void; onabort: () => void; error: Error | null }[] = [];
  const request = {
    onsuccess: () => {},
    result: {
      close: () => {},
      transaction: () => {
        const transaction = { oncomplete: () => {}, onabort: () => {}, error: null };
        transactions.push(transaction);
        const store = {
          transaction,
          put: (value: string, key: string) => asked.push(['put', key, value]),
          delete: (key: string) => asked.push(['delete', key]),
        };
        return { objectStore: () => store };
      },
    },
  };
  vi.stubGlobal('indexedDB', {
    open: () => {
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  });
  try {
    const outbox = createOutboxStorage('user-1');
    const stored = outbox.replace(new Map([['tx:2', 'corrected']]), 'tx:1');
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked).toEqual([
      ['put', 'tx:2', 'corrected'],
      ['delete', 'tx:1'],
    ]);
    expect(transactions).toHaveLength(1);
    // The browser closed the connection, so it is all asked again on a new one.
    transactions[0]!.onabort();
    await vi.waitFor(() => expect(asked).toHaveLength(4));
    transactions[1]!.error = new Error('Full');
    transactions[1]!.onabort();
    await expect(stored).rejects.toThrow('Full');
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('opening browser SQLite', () => {
  // What the worker answers when another one removed the directory it was about to.
  const failure = Object.assign(new Error('Directory not found'), { code: 'INTERNAL' });
  const storage = { getDirectory: async () => ({ keys: async function* () {} }) };

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.open.mockReset().mockResolvedValue({ execute: async () => [] });
    const locks = new Map<string, Promise<unknown>>();
    vi.stubGlobal('navigator', {
      storage,
      locks: {
        request: (name: string, _options: unknown, run: () => Promise<unknown>) => {
          const turn = (locks.get(name) ?? Promise.resolve()).then(run, run);
          locks.set(name, turn);
          return turn;
        },
      },
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('lets only one worker clean up temporary directories, even across accounts', async () => {
    const request = vi.spyOn(navigator.locks, 'request');
    let release = () => {};
    mocks.open.mockReturnValueOnce(
      new Promise((resolve) => {
        release = () => resolve({ execute: async () => [] });
      }),
    );
    const first = openLocalDatabase('one');
    await vi.waitFor(() => expect(mocks.open).toHaveBeenCalledOnce());
    const second = openLocalDatabase('two');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    expect(mocks.open).toHaveBeenCalledOnce();
    release();
    const tabs = await Promise.all([first, second]);
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(tabs.every(Boolean)).toBe(true);
    await Promise.all(tabs.map((tab) => tab?.destroy()));
  });

  it('tries once more when a tab of an older build got in its way', async () => {
    mocks.open.mockRejectedValueOnce(failure);
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
    await tab?.destroy();
  });

  it('falls back to memory if the second worker also fails', async () => {
    mocks.open.mockRejectedValue(failure);
    expect(await openLocalDatabase('one')).toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), failure);
  });

  it('does not try again where the browser cannot keep a database', async () => {
    mocks.open.mockRejectedValue(new Error('Browser OPFS sync access is not available'));
    expect(await openLocalDatabase('one')).toBeNull();
    expect(mocks.open).toHaveBeenCalledOnce();
  });

  it('does not wait forever for a tab that is stuck', async () => {
    const waited = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(waited.signal);
    vi.spyOn(navigator.locks, 'request').mockImplementation(async () => {
      waited.abort();
      throw waited.signal.reason;
    });
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledOnce();
    await tab?.destroy();
  });
});

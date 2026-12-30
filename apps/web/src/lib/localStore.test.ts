import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { PersistedTx } from '@tanstack/db-sqlite-persistence-core';
import { API_PROTOCOL_HEADER } from '@throw/shared';
import { IDBDatabase, IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createOnlineDetector,
  createOutboxStorage,
  deleteLocalDatabase,
  deleteOutbox,
  openLocalDatabase,
  queuedWriteIds,
} from './localStore';
import { updateSyncStatus } from './syncStatus';

const mocks = vi.hoisted(() => ({ open: vi.fn(), back: () => {} }));
vi.mock('./compatibility', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./compatibility')>()),
  onServerBack: (listener: () => void) => {
    mocks.back = listener;
    return () => {
      mocks.back = () => {};
    };
  },
}));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

afterEach(() => vi.restoreAllMocks());

const goesOn = async () => true;

/** One database for every tab a test opens. */
function shareSqlite() {
  const sqlite = new DatabaseSync(':memory:');
  mocks.open.mockImplementation(async () => ({
    execute: async <T>(sql: string, params: readonly unknown[] = []): Promise<readonly T[]> => {
      // The real one answers from a worker, so tabs take turns by statement.
      await new Promise((resolve) => setTimeout(resolve));
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[])) as T[];
      } catch (error) {
        // The real OPFS worker serializes SQLite errors and creates an Error in this realm.
        throw new Error(String(error));
      }
    },
    close: () => {},
  }));
  let saving: Promise<unknown> = Promise.resolve();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, callback = options as () => Promise<unknown>) => {
        // A leader holds its lock for as long as the page lives.
        if (!name.endsWith(':save')) return callback();
        saving = saving.catch(() => {}).then(callback);
        return saving;
      },
    },
  });
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: { getDirectory: async () => ({ keys: async function* () {} }) },
  });
  return sqlite;
}

it('resyncs an upgraded collection without resetting other collections during leadership', async () => {
  const sqlite = shareSqlite();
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
    await local.destroy(goesOn);
  }
});

describe('saving rows from several tabs', () => {
  const resume = (handle: string, offset: string, requiresTagState = false) => ({
    kind: 'resume' as const,
    handle,
    offset,
    shapeId: 'shape',
    updatedAt: 0,
    requiresTagState,
    movesHeard: true,
  });
  type Saved = { id: string; name: string };
  const put = (...rows: Saved[]): PersistedTx['mutations'] =>
    rows.map((value) => ({ type: 'update', key: value.id, value }));

  /** What one tab streams, saved the way the library saves it. */
  async function openTab(schemaVersion = 1) {
    const local = await openLocalDatabase('tabs-test');
    const adapter = local?.persistence.resolvePersistenceForCollection?.({
      collectionId: 'notes',
      mode: 'sync-present',
      schemaVersion,
    }).adapter;
    if (!adapter) throw new Error('Database failed to open');
    const position = await adapter.getStreamPosition?.('notes');
    let seq = position?.latestSeq ?? 0;
    const save = (
      state: ReturnType<typeof resume> | { kind: 'reset'; updatedAt: number },
      mutations: PersistedTx['mutations'] = [],
      truncate = false,
    ) => {
      seq += 1;
      return adapter.applyCommittedTx('notes', {
        txId: `${Math.random()}`,
        term: position?.latestTerm || 1,
        seq,
        rowVersion: seq,
        truncate,
        mutations,
        collectionMetadataMutations: [{ type: 'set', key: 'electric:resume', value: state }],
      });
    };
    return {
      local,
      save,
      snapshot: (state: ReturnType<typeof resume>, ...rows: Saved[]) =>
        save(state, put(...rows), true),
      rows: async () =>
        Object.fromEntries(
          ((await adapter.scanRows?.('notes')) ?? []).map(({ value }) => [value.id, value.name]),
        ),
      state: async () =>
        (await adapter.loadCollectionMetadata?.('notes'))?.find(
          ({ key }) => key === 'electric:resume',
        )?.value,
    };
  }
  const a = { id: 'a', name: 'A' };
  const b = { id: 'b', name: 'B' };
  const c = { id: 'c', name: 'C' };

  it('keeps what both saved when they numbered it alike', async () => {
    shareSqlite();
    const one = await openTab();
    await one.snapshot(resume('h', '0_inf'), a);
    const two = await openTab();
    // The second tab's first answer brings more than the first's. Both are save number 2.
    await Promise.all([
      one.save(resume('h', '5_0'), put(b)),
      two.save(resume('h', '6_0'), put(b, c)),
    ]);
    expect(await one.rows()).toEqual({ a: 'A', b: 'B', c: 'C' });
    expect(await one.state()).toMatchObject({ offset: '6_0' });
  });

  it('does not let a slow tab put older rows or an older offset back', async () => {
    shareSqlite();
    const fast = await openTab();
    await fast.snapshot(resume('h', '0_inf'), a);
    const slow = await openTab();
    await fast.save(resume('h', '5_0'), put({ id: 'a', name: 'A1' }));
    await fast.save(resume('h', '12_0'), put({ id: 'a', name: 'A2' }));
    await slow.save(resume('h', '5_0'), put({ id: 'a', name: 'A1' }));
    expect(await fast.rows()).toEqual({ a: 'A2' });
    expect(await fast.state()).toMatchObject({ offset: '12_0' });
    // Nor a snapshot it asked for earlier.
    await slow.snapshot(resume('h', '5_0'), { id: 'a', name: 'A1' });
    expect(await fast.rows()).toEqual({ a: 'A2' });
    // Once it has caught up it saves again.
    await slow.save(resume('h', '13_2'), put(b));
    await slow.save(resume('h', '13_10'), put(c));
    expect(await fast.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('claims no rows past a save that failed, until it has them all again', async () => {
    const sqlite = shareSqlite();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf'), a);
    sqlite.exec('PRAGMA query_only = 1');
    await tab.save(resume('h', '5_0'), put(b));
    sqlite.exec('PRAGMA query_only = 0');
    expect(warn).toHaveBeenCalledOnce();
    await tab.save(resume('h', '6_0'), put(c));
    expect(await tab.rows()).toEqual({ a: 'A' });
    expect(await tab.state()).toMatchObject({ offset: '0_inf' });
    // Another tab that has them all carries on, and then so does this one.
    const other = await openTab();
    await other.save(resume('h', '7_0'), put(b, c));
    await tab.save(resume('h', '7_0'));
    await tab.save(resume('h', '8_0'), put({ id: 'a', name: 'A2' }));
    expect(await tab.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('keeps a tab that streams an old log from adding to a new one', async () => {
    shareSqlite();
    const old = await openTab();
    await old.snapshot(resume('old', '0_inf'), a);
    const tab = await openTab();
    await tab.save({ kind: 'reset', updatedAt: 0 });
    // Neither while the new rows are on their way nor once they are there.
    await old.save(resume('old', '5_0'), put(b));
    expect(await tab.state()).toMatchObject({ kind: 'reset' });
    await tab.snapshot(resume('new', '0_inf'), c);
    await old.save(resume('old', '9_0'), put(a));
    expect(await tab.rows()).toEqual({ c: 'C' });
    expect(await tab.state()).toMatchObject({ handle: 'new', offset: '0_inf' });
  });

  it('goes on saving in one tab after another closed before it had its snapshot', async () => {
    shareSqlite();
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf', true), a);
    // Every page starts such rows over, and this one gets no further.
    const closed = await openTab();
    await closed.save({ kind: 'reset', updatedAt: 0 });
    await tab.save(resume('h', '5_0', true), put(b));
    expect(await tab.rows()).toEqual({ a: 'A', b: 'B' });
    expect(await tab.state()).toMatchObject({ offset: '5_0' });
    // One that does get its snapshot neither puts rows back nor keeps the first from saving.
    const second = await openTab();
    await second.save({ kind: 'reset', updatedAt: 0 });
    await second.snapshot(resume('h', '4_0', true), a);
    await tab.save(resume('h', '6_0', true), put(c));
    await second.save(resume('h', '7_0', true), put({ id: 'a', name: 'A2' }));
    expect(await tab.rows()).toEqual({ a: 'A2', b: 'B', c: 'C' });
  });

  it('has only a snapshot take the place of rows that an older build may have kept', async () => {
    shareSqlite();
    const { movesHeard: _, ...unmarked } = resume('h', '5_0', true);
    const older = await openTab();
    await older.snapshot(unmarked as ReturnType<typeof resume>, a, b);
    const tab = await openTab();
    // Neither its changes nor a snapshot from before those rows.
    await tab.save(resume('h', '6_0', true), put(c));
    await tab.snapshot(resume('h', '4_0', true), c);
    await tab.save(resume('h', '7_0', true), put(c));
    expect(await tab.rows()).toEqual({ a: 'A', b: 'B' });
    expect(await tab.state()).toEqual(unmarked);
    await tab.snapshot(resume('h', '5_0', true), a);
    await tab.save(resume('h', '8_0', true), put(c));
    expect(await tab.rows()).toEqual({ a: 'A', c: 'C' });
    expect(await tab.state()).toMatchObject({ offset: '8_0', movesHeard: true });
  });

  it('starts over where rows could have been resumed and turned out wrong', async () => {
    shareSqlite();
    const tab = await openTab();
    await tab.snapshot(resume('h', '0_inf', false), a);
    await tab.save({ kind: 'reset', updatedAt: 0 });
    expect(await tab.state()).toMatchObject({ kind: 'reset' });
    // Nor is a reset left out that brings rows, which would be lost with it.
    for (const truncate of [false, true]) {
      await tab.snapshot(resume('h', '9_0', true), a);
      await tab.save({ kind: 'reset', updatedAt: 0 }, truncate ? [] : put(b), truncate);
      expect(await tab.state()).toMatchObject({ kind: 'reset' });
      expect(await tab.rows()).toEqual(truncate ? {} : { a: 'A', b: 'B' });
    }
  });

  it('keeps a tab of the previous version out of an upgraded collection', async () => {
    shareSqlite();
    const previous = await openTab(1);
    await previous.snapshot(resume('v1', '0_inf'), a);
    const upgraded = await openTab(2);
    expect(await upgraded.rows()).toEqual({});
    await previous.save(resume('v1', '5_0'), put(b));
    expect(await upgraded.rows()).toEqual({});
    await upgraded.snapshot(resume('v2', '0_inf'), c);
    expect(await upgraded.rows()).toEqual({ c: 'C' });
  });

  it('does not tell other tabs what this one saved', async () => {
    shareSqlite();
    const post = vi.spyOn(BroadcastChannel.prototype, 'postMessage');
    const { local } = await openTab();
    const coordinator = local?.persistence.coordinator;
    coordinator?.publish('notes', {
      v: 1,
      dbName: 'tabs-test',
      collectionId: 'notes',
      senderId: 'tab',
      ts: 0,
      payload: { type: 'tx:committed' },
    });
    // Only this database's messages. Test files share a worker, and the outbox of one that is over
    // still answers when another file's outbox elects a leader (`BroadcastChannelLeader`).
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ dbName: 'tabs-test' }));
  });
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
  const open = vi.fn(() => {
    queueMicrotask(() => request.onsuccess());
    return request;
  });
  vi.stubGlobal('indexedDB', { open });
  try {
    const ids = queuedWriteIds('unreadable');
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
            const store = {
              transaction: {},
              getAllKeys: () => answer(['tx:1', 'taken:2']),
              get: () => answer('write'),
            };
            return { objectStore: () => store };
          },
        });
      },
    });
  }
  afterEach(() => vi.unstubAllGlobals());

  it('lists the writes waiting in it by their ids, without those the server has', async () => {
    stubConnections(0);
    expect(await queuedWriteIds('user-1')).toEqual(['1']);
  });

  it('opens it again when the browser has closed its connection', async () => {
    stubConnections(1);
    const outbox = createOutboxStorage('user-1');
    expect(await outbox.keys()).toEqual(['tx:1', 'taken:2']);
    expect(await outbox.get('tx:1')).toBe('write');
  });

  it('never says that a write is out if it could not be opened for that', async () => {
    stubConnections(Number.POSITIVE_INFINITY);
    const outbox = createOutboxStorage('user-1');
    await expect(outbox.delete('tx:1')).rejects.toThrow('The connection is closing.');
  });

  it('never reports one it cannot read as empty', async () => {
    stubConnections(Number.POSITIVE_INFINITY);
    const outbox = createOutboxStorage('user-1');
    await expect(outbox.keys()).rejects.toThrow('The connection is closing.');
    await expect(outbox.get('tx:1')).rejects.toThrow('The connection is closing.');
  });
});

describe('leaving the page right after a change', () => {
  /**
   * An IndexedDB whose page goes away before it hears of anything it asked. The browser then keeps
   * what was committed by then, in turn, up to a transaction that still waits for the page.
   */
  function stubLeavingPage() {
    type Asked = { committed: boolean; entries: string[] };
    const transactions: Asked[] = [];
    const connection = {
      close: () => {},
      transaction: () => {
        const asked: Asked = { committed: false, entries: [] };
        transactions.push(asked);
        const refuseOnceCommitted = () => {
          if (asked.committed) throw new DOMException('Committed', 'TransactionInactiveError');
        };
        const store = {
          transaction: {
            commit: () => {
              asked.committed = true;
            },
            abort: () => {
              transactions.splice(transactions.indexOf(asked), 1);
            },
          },
          getAllKeys: () => ({}),
          get: () => ({}),
          put: (_: string, key: string) => {
            refuseOnceCommitted();
            asked.entries.push(key);
          },
          delete: refuseOnceCommitted,
        };
        return { objectStore: () => store };
      },
    };
    vi.stubGlobal('indexedDB', {
      open: () => {
        const request = { result: connection, onsuccess: () => {} };
        queueMicrotask(() => request.onsuccess());
        return request;
      },
    });
    return () => {
      const waiting = transactions.findIndex(({ committed }) => !committed);
      const kept = waiting < 0 ? transactions : transactions.slice(0, waiting);
      return kept.flatMap(({ entries }) => entries);
    };
  }
  afterEach(() => vi.unstubAllGlobals());
  /** Lets the page go on, but not hear from the browser. */
  const settle = () => new Promise((resolve) => setTimeout(resolve));

  it('keeps it', async () => {
    const kept = stubLeavingPage();
    void createOutboxStorage('user-1').set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['tx:1']);
  });

  it('keeps it behind whatever else the outbox was asked', async () => {
    const kept = stubLeavingPage();
    const outbox = createOutboxStorage('user-1');
    void outbox.keys();
    void outbox.get('tx:0');
    void queuedWriteIds('user-1');
    void outbox.delete('tx:0');
    void outbox.replace(new Map([['taken:0', 'write']]), 'tx:0');
    await settle();
    void outbox.set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['taken:0', 'tx:1']);
  });

  it('keeps it while this tab or another compares what is kept of a taken write', async () => {
    const kept = stubLeavingPage();
    const outbox = createOutboxStorage('user-1');
    void outbox.taken?.revise('0', (value) => value);
    void outbox.taken?.forget('0', 'write');
    void createOutboxStorage('user-1').taken?.revise('0', (value) => value);
    await settle();
    void outbox.set('tx:1', 'write');
    await settle();
    expect(kept()).toEqual(['tx:1']);
  });
});

/** Web Locks as browsers grant them to every tab: one holder per name, the rest in line. */
function stubLocks() {
  const lines = new Map<string, Promise<unknown>>();
  const request = (name: string, run: () => Promise<unknown>) => {
    const turn = (lines.get(name) ?? Promise.resolve()).then(run, run);
    lines.set(name, turn);
    return turn;
  };
  vi.stubGlobal('navigator', { locks: { request } });
}

describe('a taken write that two tabs keep', () => {
  beforeEach(() => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    stubLocks();
  });
  afterEach(() => vi.unstubAllGlobals());

  async function twoTabs() {
    const tabs = [createOutboxStorage('user-1'), createOutboxStorage('user-1')] as const;
    await tabs[0].set('tx:1', 'queued');
    await tabs[0].replace(new Map([['taken:1', '0']]), 'tx:1');
    return tabs;
  }

  it('is read and stored by one tab at a time, so that neither undoes the other', async () => {
    const tabs = await twoTabs();
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        tabs[index % 2]?.taken?.revise('1', (value) => String(Number(value) + 1)),
      ),
    );
    expect(await tabs[0].taken?.get('1')).toBe('20');
  });

  it('has its place kept while another tab is busy with another one', async () => {
    const [tab] = await twoTabs();
    await tab.replace(new Map([['taken:2', 'kept']]));
    void navigator.locks.request('throw-outbox-user-1:taken:1', () => new Promise(() => {}));
    void tab.taken?.revise('1', () => 'later');
    await tab.taken?.revise('2', () => 'later');
    expect(await tab.taken?.all()).toEqual([
      { id: '1', value: '0' },
      { id: '2', value: 'later' },
    ]);
  });

  it('is still revised, or forgotten, when the browser has closed the connection', async () => {
    const [tab] = await twoTabs();
    const { transaction } = IDBDatabase.prototype;
    /** Has the browser refuse the next one of this kind on the open connection. */
    const failNext = (mode: IDBTransactionMode) => {
      IDBDatabase.prototype.transaction = function (...asked) {
        if ((asked[1] ?? 'readonly') !== mode) return transaction.apply(this, asked);
        IDBDatabase.prototype.transaction = transaction;
        throw new DOMException('Closing', 'InvalidStateError');
      };
    };
    try {
      failNext('readonly');
      await tab.taken?.revise('1', (value) => `${value}+`);
      failNext('readwrite');
      await tab.taken?.revise('1', (value) => `${value}+`);
      expect(await tab.taken?.get('1')).toBe('0++');
      failNext('readwrite');
      await tab.taken?.forget('1');
      expect(await tab.keys()).toEqual([]);
    } finally {
      IDBDatabase.prototype.transaction = transaction;
    }
  });

  it('is still revised, or forgotten, beside other changes', async () => {
    const [tab] = await twoTabs();
    const revised = tab.taken?.revise('1', (value) => `${value}+`);
    await Promise.all([revised, tab.set('tx:2', 'queued'), tab.set('tx:3', 'queued')]);
    expect(await tab.taken?.get('1')).toBe('0+');
    const forgotten = tab.taken?.forget('1', '0+');
    await Promise.all([forgotten, tab.set('tx:4', 'queued')]);
    expect(await tab.keys()).toEqual(['tx:2', 'tx:3', 'tx:4']);
  });

  it('does not come back once the other tab has forgotten it', async () => {
    const tabs = await twoTabs();
    const revise = vi.fn((value: string) => value);
    await Promise.all([tabs[0].taken?.forget('1'), tabs[1].taken?.revise('1', revise)]);
    await tabs[1].taken?.revise('1', revise);
    expect(await tabs[1].keys()).toEqual([]);
    // The first `take` of a write must store it all the same.
    await tabs[1].replace(new Map([['taken:1', 'again']]), 'tx:1');
    expect(await tabs[0].taken?.get('1')).toBe('again');
  });
});

it('stores a write again that it could not remove, but not one that it did', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const failRemovals = () =>
    vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
      throw new DOMException('Lost', 'UnknownError');
    });
  try {
    const outbox = createOutboxStorage('user-1');
    await outbox.set('tx:1', 'first');
    for (const remove of [() => outbox.delete('tx:1'), () => outbox.replace(new Map(), 'tx:1')]) {
      const failing = failRemovals();
      await expect(remove()).rejects.toThrow('Lost');
      failing.mockRestore();
      await outbox.replace(new Map([['tx:1', 'corrected']]));
      expect(await outbox.get('tx:1')).toBe('corrected');
    }
    await outbox.delete('tx:1');
    await outbox.replace(new Map([['tx:1', 'late']]));
    expect(await outbox.keys()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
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
    const stored = outbox.replace(new Map([['tx:2', 'corrected']]), 'tx:1', 'tx:3');
    await vi.waitFor(() => expect(asked).toHaveLength(3));
    expect(asked).toEqual([
      ['put', 'tx:2', 'corrected'],
      ['delete', 'tx:1'],
      ['delete', 'tx:3'],
    ]);
    expect(transactions).toHaveLength(1);
    // The browser closed the connection, so it is all asked again on a new one.
    transactions[0]!.onabort();
    await vi.waitFor(() => expect(asked).toHaveLength(6));
    transactions[1]!.error = new Error('Full');
    transactions[1]!.onabort();
    await expect(stored).rejects.toThrow('Full');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps a write out of the outbox once it has left, however it is stored after that', async () => {
  const stored = new Map<string, string>();
  const ask = <T>(answer: () => T) => {
    const request = { result: undefined as T, onsuccess: () => {} };
    queueMicrotask(() => {
      request.result = answer();
      request.onsuccess();
    });
    return request;
  };
  vi.stubGlobal('indexedDB', {
    open: () =>
      ask(() => ({
        close: () => {},
        transaction: () => {
          const transaction = {
            oncomplete: () => {},
            objectStore: () => ({
              transaction,
              getAllKeys: () => ask(() => [...stored.keys()]),
              get: (key: string) => ask(() => stored.get(key)),
              put: (value: string, key: string) => ask(() => void stored.set(key, value)),
              delete: (key: string) => ask(() => void stored.delete(key)),
            }),
          };
          setTimeout(() => transaction.oncomplete());
          return transaction;
        },
      })),
  });
  try {
    const outbox = createOutboxStorage('user-1');
    await outbox.set('tx:1', 'first');
    await outbox.set('tx:2', 'second');
    await outbox.replace(new Map([['taken:1', 'first']]), 'tx:1');
    // Corrections that were already on their way.
    await outbox.set('tx:1', 'corrected');
    await outbox.replace(new Map([['tx:1', 'corrected']]), 'tx:2');
    expect(await outbox.keys()).toEqual(['taken:1']);
    expect(await outbox.taken?.all()).toEqual([{ id: '1', value: 'first' }]);
    // As another tab found it before this one stored it again.
    await outbox.taken?.forget('1', 'older');
    expect(await outbox.keys()).toEqual(['taken:1']);
    await outbox.taken?.forget('1', 'first');
    expect(await outbox.taken?.all()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

describe('an account that is signing out', () => {
  let isSigningOut = false;
  /** The device's databases, and the connections to them. */
  const databases = new Map<string, Map<string, string>>();
  const connections: { closed: boolean }[] = [];

  beforeEach(() => {
    isSigningOut = false;
    databases.clear();
    connections.length = 0;
    const ask = <T>(answer: () => T) => {
      const request = { result: undefined as T, onsuccess: () => {} };
      queueMicrotask(() => {
        request.result = answer();
        request.onsuccess();
      });
      return request;
    };
    const connect = (name: string) => {
      // Opening one that is not there makes it.
      const rows = databases.get(name) ?? new Map<string, string>();
      databases.set(name, rows);
      const connection = {
        closed: false,
        close: () => {
          connection.closed = true;
        },
        transaction: () => {
          if (connection.closed) throw new DOMException('Closing.', 'InvalidStateError');
          const transaction = {
            oncomplete: () => {},
            objectStore: () => ({
              transaction,
              getAllKeys: () => ask(() => [...rows.keys()]),
              get: (key: string) => ask(() => rows.get(key)),
              put: (value: string, key: string) => ask(() => void rows.set(key, value)),
              delete: (key: string) => ask(() => void rows.delete(key)),
            }),
          };
          setTimeout(() => transaction.oncomplete());
          return transaction;
        },
      };
      connections.push(connection);
      return connection;
    };
    vi.stubGlobal('indexedDB', {
      open: (name: string) => ask(() => connect(name)),
      deleteDatabase: (name: string) => databases.delete(name),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['a write the server has taken', { 'taken:1': 'again' }, 'tx:1'],
    ['what a refused write leaves', { 'tx:2': 'corrected' }, 'tx:1'],
    ['a queued write that is stored again', { 'tx:2': 'corrected' }, null],
    ['a taken write that is over', {}, 'taken:1'],
    ['a taken write whose place moves on', null, 'taken:1'],
  ])('does not get its outbox back for %s', async (_, entries, gone) => {
    for (const closed of ['before', 'as it is stored', 'by the deletion']) {
      isSigningOut = false;
      const outbox = createOutboxStorage('user-1', () => isSigningOut);
      await outbox.set('tx:1', 'first');
      await outbox.set('tx:2', 'second');
      if (gone === 'taken:1') await outbox.replace(new Map([['taken:1', 'first']]), 'tx:1');
      const signOut = () => {
        isSigningOut = true;
        for (const connection of connections) connection.closed = true;
        deleteOutbox('user-1');
      };
      const [connection] = connections.slice(-1) as unknown as { onversionchange: () => void }[];
      if (closed === 'by the deletion') connection?.onversionchange();
      if (closed !== 'as it is stored') signOut();
      const stored =
        gone === 'taken:1'
          ? entries
            ? outbox.taken?.forget('1')
            : outbox.taken?.revise('1', (value) => `${value}, later`)
          : gone
            ? outbox.replace(new Map(Object.entries(entries ?? {})), gone)
            : outbox.set('tx:2', 'corrected');
      // Asked for while the account stood, and refused by the browser after.
      if (closed === 'as it is stored') signOut();
      await stored?.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect([closed, ...databases.keys()]).toEqual([closed]);
    }
  });

  it.each([
    ['another tab has its lock', true],
    ['it is compared', false],
  ])(
    'does not get its outbox back for a taken write if it starts while %s',
    async (_, isLocked) => {
      stubLocks();
      const outbox = createOutboxStorage('user-1', () => isSigningOut);
      await outbox.replace(new Map([['taken:1', 'first']]));
      const signOut = () => {
        isSigningOut = true;
        for (const connection of connections) connection.closed = true;
        deleteOutbox('user-1');
      };
      let letGo = () => {};
      if (isLocked)
        void navigator.locks.request(
          'throw-outbox-user-1:taken:1',
          () =>
            new Promise<void>((resolve) => {
              letGo = resolve;
            }),
        );
      const revise = vi.fn((value: string) => {
        signOut();
        return `${value}, later`;
      });
      const revised = expect(outbox.taken?.revise('1', revise)).rejects.toThrow('signing out');
      if (isLocked) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        signOut();
        letGo();
      }
      await revised;
      expect(revise).toHaveBeenCalledTimes(isLocked ? 0 : 1);
      expect(databases.size).toBe(0);
    },
  );

  it('says that another tab has deleted its outbox, and does not make it anew', async () => {
    const onDeleted = vi.fn();
    let isGone = false;
    const outbox = createOutboxStorage(
      'user-1',
      () => isSigningOut,
      onDeleted,
      () => isGone,
    );
    await outbox.set('tx:1', 'first');
    type Connection = { onversionchange: (event: { newVersion: number | null }) => void };
    const [connection] = connections as unknown as [Connection];
    isSigningOut = true;
    connection.onversionchange({ newVersion: null });
    deleteOutbox('user-1');
    expect(onDeleted).toHaveBeenCalledOnce();
    // As a try that ends only now does.
    await expect(outbox.delete('tx:1')).rejects.toThrow('signing out');
    await expect(outbox.keys()).rejects.toThrow('signing out');
    // It is done, and the page is still open.
    isSigningOut = false;
    isGone = true;
    await expect(outbox.keys()).rejects.toThrow('signed out');
    await expect(outbox.set('tx:3', 'late')).rejects.toThrow('signed out');
    expect(databases.size).toBe(0);
    // It has signed in again.
    isGone = false;
    await outbox.set('tx:2', 'new');
    expect(await outbox.keys()).toEqual(['tx:2']);
    expect(onDeleted).toHaveBeenCalledOnce();
  });

  it('lets a queued write be tried again if the sign-out is cut short', async () => {
    const outbox = createOutboxStorage('user-1', () => isSigningOut);
    await outbox.set('tx:1', 'first');
    isSigningOut = true;
    // The outbox sets no time for the next try when this fails.
    await outbox.set('tx:1', 'tried once');
    await expect(outbox.set('tx:2', 'new')).rejects.toThrow('signing out');
    // Another page finds it there.
    const next = createOutboxStorage('user-1', () => isSigningOut);
    expect(await next.get('tx:1')).toBe('first');
    await next.set('tx:1', 'tried twice');
  });

  it('keeps its writes until then', async () => {
    const outbox = createOutboxStorage('user-1', () => isSigningOut);
    await outbox.set('tx:1', 'first');
    connections[0]!.closed = true;
    await outbox.replace(new Map([['taken:1', 'first']]), 'tx:1');
    expect(await outbox.keys()).toEqual(['taken:1']);
  });
});

describe('a database that stops answering while the server cannot be reached', () => {
  let answering: Promise<void>;
  let answer = () => {};
  const stop = () => {
    answering = new Promise((resolve) => {
      answer = resolve;
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function open() {
    shareSqlite();
    const sqlite = await mocks.open();
    mocks.open.mockResolvedValue({
      ...sqlite,
      execute: (...asked: unknown[]) => answering.then(() => sqlite.execute(...asked)),
    });
    const local = await openLocalDatabase('silent-test');
    const read = (collectionId: string) =>
      local?.persistence
        .resolvePersistenceForCollection?.({
          collectionId,
          mode: 'sync-present',
          schemaVersion: 1,
        })
        .adapter.loadSubset(collectionId, {});
    let isOver = false;
    void local?.whileAnswering(new Promise(() => {})).then(() => {
      isOver = true;
    });
    return { read, isOver: () => isOver };
  }

  it('ends the wait for it after ten seconds, but not the reading', async () => {
    stop();
    const { read, isOver } = await open();
    const rows = read('notes');
    await vi.advanceTimersByTimeAsync(9000);
    expect(isOver()).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(isOver()).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    answer();
    await vi.advanceTimersByTimeAsync(100);
    expect(await rows).toEqual([]);
  });

  it('counts from its last answer, however long all of them take', async () => {
    stop();
    const { read, isOver } = await open();
    for (const id of ['a', 'b', 'c', 'd']) {
      const rows = read(id);
      await vi.advanceTimersByTimeAsync(8000);
      answer();
      await vi.advanceTimersByTimeAsync(100);
      expect(await rows).toEqual([]);
      stop();
    }
    expect(isOver()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(isOver()).toBe(true);
  });
});

describe('a database that is slow while the server cannot give the rows either', () => {
  const mark = { [API_PROTOCOL_HEADER]: '1' };
  const check = { min: 1, max: 1 };
  const rows = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  let table: () => Response;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    Object.assign(check, { min: 1, max: 1 });
    table = rows;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        if (input.includes('/api/shapes/')) return table();
        const isCheck = input.endsWith('/api/compatibility');
        return Response.json(isCheck ? check : { user: {} }, { headers: mark });
      }),
    );
  });
  afterEach(() => {
    updateSyncStatus({ incompatibility: null, signedOut: false, offline: false });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /**
   * Reads notes from a database that never gives them, behind another read that it may answer. `unread`
   * is told of what is given up.
   */
  async function readSilent() {
    shareSqlite();
    const sqlite = await mocks.open();
    let reads = 0;
    let answerOthers = () => {};
    const others = new Promise<void>((resolve) => {
      answerOthers = resolve;
    });
    mocks.open.mockResolvedValue({
      ...sqlite,
      execute: async (sql: string, params: readonly unknown[] = []) => {
        await others;
        // The other collection's rows are read first.
        if (/^\s*SELECT key, value, metadata, row_version/.test(sql) && reads++ > 0)
          await new Promise(() => {});
        return sqlite.execute(sql, params);
      },
    });
    const unread = vi.fn();
    const local = await openLocalDatabase('paused-test', unread);
    for (const collectionId of ['others', 'notes'])
      void local?.persistence
        .resolvePersistenceForCollection?.({ collectionId, mode: 'sync-present', schemaVersion: 1 })
        .adapter.loadSubset(collectionId, {});
    return { answerOthers, unread };
  }

  it.each([
    ['the server needs a newer app', () => Object.assign(check, { min: 2, max: 2 })],
    ['the session has ended', () => updateSyncStatus({ signedOut: true })],
    // As a page starts it has asked for no table yet: that waits for the device too.
    [
      'a proxy refuses the tables, though the check works',
      () => {
        table = () => new Response(null, { status: 401 });
      },
    ],
    [
      'a sign-in page answers for the tables',
      () => {
        table = () => new Response('<html>Sign in</html>');
      },
    ],
  ])('is waited for while %s, and given up once sync can go on', async (_, pause) => {
    pause();
    const { unread } = await readSilent();
    await vi.advanceTimersByTimeAsync(35_000);
    expect(unread).not.toHaveBeenCalled();
    Object.assign(check, { min: 1, max: 1 });
    updateSyncStatus({ signedOut: false });
    table = rows;
    await vi.advanceTimersByTimeAsync(11_000);
    expect(unread).toHaveBeenCalledWith('notes');
  });

  it('is waited for while a proxy refuses the table that it is read for, not another', async () => {
    let refused = 'notes';
    const answer = table;
    vi.mocked(fetch).mockImplementation(async (input) => {
      const { pathname } = new URL(String(input), 'https://throw.example');
      if (pathname.endsWith(`/shapes/${refused}`)) return new Response(null, { status: 401 });
      if (pathname.includes('/api/shapes/')) return answer();
      return Response.json(pathname.endsWith('/compatibility') ? check : {}, { headers: mark });
    });
    const { answerOthers, unread } = await readSilent();
    answerOthers();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(unread).not.toHaveBeenCalled();
    refused = 'tasks';
    await vi.advanceTimersByTimeAsync(11_000);
    expect(unread).toHaveBeenCalledExactlyOnceWith('notes');
  });

  it('is not given up if it answers another read before the server says that it has the rows', async () => {
    const asked: (() => void)[] = [];
    vi.mocked(fetch).mockImplementation((input) =>
      String(input).includes('/api/shapes/')
        ? new Promise((resolve) => asked.push(() => resolve(table())))
        : Promise.resolve(Response.json(check, { headers: mark })),
    );
    // It does one thing at a time, so the notes are in line behind these.
    const { answerOthers, unread } = await readSilent();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(asked).toHaveLength(2);
    answerOthers();
    await vi.advanceTimersByTimeAsync(100);
    for (const answer of asked.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(5000);
    expect(unread).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(6000);
    for (const answer of asked.splice(0)) answer();
    await vi.advanceTimersByTimeAsync(100);
    expect(unread).toHaveBeenCalledExactlyOnceWith('notes');
  });
});

it('does not hold up a sign-out when the database never closes', async () => {
  vi.useFakeTimers();
  shareSqlite();
  const inUse = new DOMException('In use', 'NoModificationAllowedError');
  Object.defineProperty(navigator, 'storage', {
    configurable: true,
    value: {
      getDirectory: async () => ({
        async *keys() {
          yield 'throw-stuck-test.sqlite';
        },
        removeEntry: async () => {
          throw inUse;
        },
      }),
    },
  });
  mocks.open.mockResolvedValue({ execute: async () => [], close: () => new Promise(() => {}) });
  try {
    const local = await openLocalDatabase('stuck-test');
    const gone = vi.fn();
    const failed = vi.fn();
    void local?.destroy(goesOn).then(gone, failed);
    await vi.advanceTimersByTimeAsync(4000);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    // The next start of the app deletes it then.
    expect(failed).toHaveBeenCalledExactlyOnceWith(inUse);
    expect(gone).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['closes', undefined],
  // As SQLite says when a statement still runs. The package has ended its worker all the same.
  ['fails to close', new Error('unable to close')],
])(
  'lets other tabs read a collection once it %s, though its own read never ends',
  async (_, error) => {
    let end = () => {};
    shareSqlite();
    const database = await mocks.open();
    mocks.open.mockResolvedValueOnce({
      ...database,
      // The worker is ended as the database closes, and answers nothing that it was asked before.
      execute: (sql: string, params: readonly unknown[]) =>
        sql.includes('FROM collection_metadata')
          ? new Promise(() => {})
          : database.execute(sql, params),
      close: () =>
        new Promise<void>((resolve, reject) => {
          end = () => (error ? reject(error) : resolve());
        }),
    });
    const openNotes = async () => {
      const local = await openLocalDatabase('cut-off-test');
      const adapter = local?.persistence.resolvePersistenceForCollection?.({
        collectionId: 'notes',
        mode: 'sync-present',
      }).adapter;
      if (!local || !adapter) throw new Error('Database failed to open');
      // Makes the tables.
      await adapter.getStreamPosition?.('notes');
      return { local, adapter };
    };
    const stuck = await openNotes();
    const cutOff = vi.fn();
    void stuck.adapter.loadCollectionMetadata?.('notes').then(cutOff, cutOff);
    const other = await openNotes();
    const read = vi.fn();
    void other.adapter.loadCollectionMetadata?.('notes').then(read);
    const gone = stuck.local.destroy(goesOn).catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Until then it could still save.
    expect(read).not.toHaveBeenCalled();
    end();
    await gone;
    await vi.waitFor(() => expect(read).toHaveBeenCalledWith([]));
    // Told that the device has nothing, the page that closed it would ask the server for everything.
    expect(cutOff).not.toHaveBeenCalled();
  },
);

describe('deleting a database whose files are partly in use', () => {
  const inUse = new DOMException('In use', 'NoModificationAllowedError');

  function storeFiles(names: string[], held: string) {
    const files = new Set(names);
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: {
        getDirectory: async () => ({
          async *keys() {
            yield* [...files];
          },
          removeEntry: async (name: string) => {
            if (name === held) throw inUse;
            files.delete(name);
          },
        }),
      },
    });
    return files;
  }

  it('deletes the others, says that one is left, and leaves another account alone', async () => {
    const files = storeFiles(
      ['throw-ada.sqlite-journal', 'throw-ada.sqlite-wal', 'throw-ada.sqlite', 'throw-ada2.sqlite'],
      'throw-ada.sqlite-journal',
    );
    await expect(deleteLocalDatabase('ada', goesOn)).rejects.toBe(inUse);
    expect([...files]).toEqual(['throw-ada.sqlite-journal', 'throw-ada2.sqlite']);
  });

  it('keeps the journal of a database that stays, which may need it', async () => {
    const names = ['throw-ada.sqlite-journal', 'throw-ada.sqlite'];
    const files = storeFiles(names, 'throw-ada.sqlite');
    await expect(deleteLocalDatabase('ada', goesOn)).rejects.toBe(inUse);
    expect([...files]).toEqual(names);
  });

  it('leaves the rest once the account has signed in again', async () => {
    const files = storeFiles(['throw-ada.sqlite', 'throw-ada.sqlite-journal'], '');
    await deleteLocalDatabase('ada', async () => files.size === 2);
    expect([...files]).toEqual(['throw-ada.sqlite-journal']);
  });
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
    await Promise.all(tabs.map((tab) => tab?.destroy(goesOn)));
  });

  it('tries once more when a tab of an older build got in its way', async () => {
    mocks.open.mockRejectedValueOnce(failure);
    const tab = await openLocalDatabase('one');
    expect(tab).not.toBeNull();
    expect(mocks.open).toHaveBeenCalledTimes(2);
    expect(console.warn).not.toHaveBeenCalled();
    await tab?.destroy(goesOn);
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
    await tab?.destroy(goesOn);
  });
});

describe('once the server is back', () => {
  it('has the outbox try again, but is no news of the connection', () => {
    const detector = createOnlineDetector();
    const changed = vi.fn();
    const connected = vi.fn();
    detector.subscribe(changed);
    const stop = detector.onConnection(connected);
    mocks.back();
    expect(changed).toHaveBeenCalledOnce();
    expect(connected).not.toHaveBeenCalled();
    window.dispatchEvent(new Event('online'));
    expect(changed).toHaveBeenCalledTimes(2);
    expect(connected).toHaveBeenCalledOnce();
    stop();
    window.dispatchEvent(new Event('online'));
    expect(connected).toHaveBeenCalledOnce();
    // As signing out does.
    detector.dispose();
    mocks.back();
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('goes on after a listener that fails, in the middle of an answer', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const detector = createOnlineDetector();
    detector.subscribe(() => {
      throw new Error('Not now');
    });
    const changed = vi.fn();
    detector.subscribe(changed);
    expect(() => mocks.back()).not.toThrow();
    expect(changed).toHaveBeenCalledOnce();
    detector.dispose();
  });
});

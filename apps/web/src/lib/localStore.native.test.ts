import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { PersistedTx } from '@tanstack/db-sqlite-persistence-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The native side, which outlives a page load: files, and connections open to them. */
const device = vi.hoisted(() => ({
  files: new Map<string, DatabaseSync>(),
  open: new Set<string>(),
  /** Closed with a transaction open, which keeps the file locked until the app's process ends. */
  locked: new Set<string>(),
  opened: 0,
  /** Whether a deletion gets no answer. */
  silent: false,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
}));
vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: async () => ({ connected: true, connectionType: 'wifi' }),
    addListener: async () => ({ remove: async () => {} }),
  },
}));
vi.mock('@capacitor-community/sqlite', () => {
  class Connection {
    constructor(private readonly name: string) {}
    private use<T>(statement: (database: DatabaseSync) => T) {
      const file = device.files.get(this.name);
      if (!file || !device.open.has(this.name)) throw new Error('Database not opened');
      try {
        return statement(file);
      } catch (error) {
        // The bridge passes the message on, in an error of this realm.
        throw new Error(String(error));
      }
    }
    isDBOpen = async () => ({ result: device.open.has(this.name) });
    open = async () => {
      if (device.locked.has(this.name)) throw new Error('Open: database is locked (code 5)');
      device.opened += 1;
      if (!device.files.has(this.name)) device.files.set(this.name, new DatabaseSync(':memory:'));
      device.open.add(this.name);
    };
    execute = async (sql: string) => {
      this.use((database) => database.exec(sql));
    };
    run = async (sql: string, params: SQLInputValue[] = []) => {
      this.use((database) => database.prepare(sql).run(...params));
    };
    query = async (sql: string, params: SQLInputValue[] = []) => ({
      values: this.use((database) => database.prepare(sql).all(...params)),
    });
    delete = async () => {
      if (device.silent) await new Promise(() => {});
      this.use((database) => database.close());
      device.files.delete(this.name);
      device.open.delete(this.name);
    };
  }
  /** As the plugin's: it knows the connections made through it, and closes any others it finds. */
  class SQLiteConnection {
    private readonly known = new Map<string, Connection>();
    checkConnectionsConsistency = async () => {
      const consistent = this.known.size > 0 && [...device.open].every((n) => this.known.has(n));
      if (!consistent) {
        for (const name of device.open) {
          if (device.files.get(name)?.isTransaction) device.locked.add(name);
        }
        device.open.clear();
        this.known.clear();
      }
      return { result: consistent };
    };
    isDatabase = async (name: string) => ({ result: device.files.has(name) });
    isConnection = async (name: string) => ({ result: this.known.has(name) });
    retrieveConnection = async (name: string) => this.known.get(name);
    createConnection = async (name: string) => {
      const connection = new Connection(name);
      this.known.set(name, connection);
      return connection;
    };
    closeConnection = async (name: string) => {
      device.open.delete(name);
      this.known.delete(name);
    };
  }
  const CapacitorSQLite = {
    getDatabaseList: async () => {
      if (device.files.size === 0) throw new Error('No databases available');
      return { values: [...device.files.keys()].map((name) => `${name}SQLite.db`) };
    },
    rollbackTransaction: async ({ database }: { database: string }) => {
      if (!device.open.has(database)) throw new Error('No available connection for database');
      const file = device.files.get(database);
      if (file?.isTransaction) file.exec('ROLLBACK');
    },
  };
  return { CapacitorSQLite, SQLiteConnection };
});

let store: typeof import('./localStore');
/** A page load: the page's own state is new, the device's is not. */
async function load() {
  vi.resetModules();
  store = await import('./localStore');
}

beforeEach(async () => {
  device.files.clear();
  device.open.clear();
  device.locked.clear();
  // Live reload serves the app over HTTP, which has no Web Locks.
  Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
  await load();
});
afterEach(() => vi.restoreAllMocks());

const resume = (offset: string) => ({
  kind: 'resume' as const,
  handle: 'h',
  offset,
  shapeId: 'shape',
  updatedAt: 0,
  requiresTagState: false,
});

async function openNotes(userId: string, schemaVersion = 1) {
  const local = await store.openLocalDatabase(userId);
  const adapter = local?.persistence.resolvePersistenceForCollection?.({
    collectionId: 'notes',
    mode: 'sync-present',
    schemaVersion,
  }).adapter;
  if (!local || !adapter) throw new Error('Database failed to open');
  let seq = (await adapter.getStreamPosition?.('notes'))?.latestSeq ?? 0;
  return {
    local,
    adapter,
    save: (offset: string, names: Record<string, string>, truncate = false) => {
      seq += 1;
      return adapter.applyCommittedTx('notes', {
        txId: `${offset}-${seq}`,
        term: 1,
        seq,
        rowVersion: seq,
        truncate,
        mutations: Object.entries(names).map(([id, name]) => ({
          type: 'update',
          key: id,
          value: { id, name },
        })) as PersistedTx['mutations'],
        collectionMetadataMutations: [
          { type: 'set', key: 'electric:resume', value: resume(offset) },
        ],
      });
    },
    rows: async () =>
      Object.fromEntries(
        ((await adapter.scanRows?.('notes')) ?? []).map(({ value }) => [value.id, value.name]),
      ),
    offset: async () =>
      (await adapter.loadCollectionMetadata?.('notes'))?.find(
        ({ key }) => key === 'electric:resume',
      )?.value,
  };
}

describe('the Android app’s database', () => {
  it('keeps rows and where they are in their log across a page load', async () => {
    const first = await openNotes('ada');
    await first.save('0_inf', { a: 'A' }, true);
    await first.save('5_0', { b: 'B' });
    await load();
    const next = await openNotes('ada');
    expect(await next.rows()).toEqual({ a: 'A', b: 'B' });
    expect(await next.offset()).toMatchObject({ offset: '5_0' });
  });

  it('saves one at a time and never goes back in the log, without Web Locks', async () => {
    const page = await openNotes('ada');
    await page.save('0_inf', { a: 'A' }, true);
    await Promise.all([
      page.save('5_0', { a: 'A1' }),
      page.save('12_0', { a: 'A2' }),
      page.save('6_0', { a: 'older' }),
    ]);
    expect(await page.rows()).toEqual({ a: 'A2' });
    expect(await page.offset()).toMatchObject({ offset: '12_0' });
  });

  it('claims no rows past a save that failed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await openNotes('ada');
    await page.save('0_inf', { a: 'A' }, true);
    const file = device.files.get('throw-ada');
    file?.exec('PRAGMA query_only = 1');
    await page.save('5_0', { b: 'B' });
    file?.exec('PRAGMA query_only = 0');
    await page.save('6_0', { c: 'C' });
    expect(await page.rows()).toEqual({ a: 'A' });
    expect(await page.offset()).toMatchObject({ offset: '0_inf' });
  });

  // The fix in `patches/`, which is to the code both drivers share.
  it('forgets where a collection was in its shape when its schema changes', async () => {
    const old = await openNotes('ada', 1);
    await old.save('5_0', { a: 'A' }, true);
    await load();
    const upgraded = await openNotes('ada', 2);
    expect(await upgraded.rows()).toEqual({});
    expect(await upgraded.offset()).toBeUndefined();
  });

  it('starts clean after a page that closed in the middle of a save', async () => {
    const page = await openNotes('ada');
    await page.save('0_inf', { a: 'A' }, true);
    device.files.get('throw-ada')?.exec('BEGIN IMMEDIATE');
    await load();
    const next = await openNotes('ada');
    await next.save('5_0', { b: 'B' });
    expect(await next.rows()).toEqual({ a: 'A', b: 'B' });
  });

  it('deletes another account’s database without closing the one in use', async () => {
    await (await openNotes('bob')).save('0_inf', { b: 'B' }, true);
    await load();
    const page = await openNotes('ada');
    await page.save('0_inf', { a: 'A' }, true);
    await store.deleteLocalDatabase('bob', async () => true);
    expect([...device.files.keys()]).toEqual(['throw-ada']);
    await page.save('5_0', { a: 'A1' });
    expect(await page.rows()).toEqual({ a: 'A1' });
  });

  it('does not hold up a sign-out when the database never answers', async () => {
    const page = await openNotes('ada');
    vi.useFakeTimers();
    try {
      device.silent = true;
      const failed = vi.fn();
      void page.local.destroy(async () => true).catch(failed);
      await vi.advanceTimersByTimeAsync(4000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      device.silent = false;
      vi.useRealTimers();
    }
  });

  it('is deleted when its account signs out, and is new after signing in again', async () => {
    const page = await openNotes('ada');
    await page.save('0_inf', { a: 'A' }, true);
    await page.local.destroy(async () => true);
    expect(device.files.size).toBe(0);
    device.opened = 0;
    await store.deleteLocalDatabase('ada', async () => true);
    // As every later start asks: it must not make the file only to delete it.
    expect(device.opened).toBe(0);
    await load();
    expect(await (await openNotes('ada')).rows()).toEqual({});
  });
});

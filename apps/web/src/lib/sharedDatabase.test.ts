import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { createCollection, type SyncConfig } from '@tanstack/db';
import { persistedCollectionOptions } from '@tanstack/db-sqlite-persistence-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openLocalDatabase } from './localStore';

// Tabs of one account share a database, but each runs its own stream and numbers its own
// saves (ADR 0002). These tests run real tabs of the persistence package on one SQLite file and
// choose the order their streams deliver in.

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

type Row = { id: string; text?: string; pinned?: boolean };
type Sync = Parameters<SyncConfig<Row, string>['sync']>[0];
type Change = { offset: string; row: Row };

/** The server's log for the shape. Like Electric, an update carries only what it changed. */
const log: Change[] = [
  { offset: '10_0', row: { id: 'note', text: 'middle' } },
  { offset: '20_0', row: { id: 'note', text: 'newest' } },
  { offset: '30_0', row: { id: 'note', pinned: true } },
];
const snapshot: Row = { id: 'note', text: 'old', pinned: false };
const order = (offset: string) => {
  const [tx = '', op] = offset.split('_');
  return Number(tx) + (op === 'inf' ? 0.5 : 0);
};
const changesAfter = (from: string) => log.filter((c) => order(c.offset) > order(from));

let directory: string;
let clock: number;
/** The database refuses rows with this text, as a locked or full one would. */
let refused: string | null;
const openTabs: { close: () => Promise<void> }[] = [];
/** Long enough for tabs to hear of each other's writes. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function openTab() {
  const sqlite = new DatabaseSync(join(directory, 'shared.sqlite'));
  sqlite.exec('PRAGMA busy_timeout = 0');
  mocks.open.mockResolvedValue({
    execute: async (sql: string, params: readonly unknown[] = []) => {
      const text = refused;
      if (text && params.some((param) => String(param).includes(text))) {
        throw new Error('disk is full');
      }
      for (;;) {
        try {
          return sqlite.prepare(sql).all(...(params as SQLInputValue[]));
        } catch (error) {
          // Another tab is in the middle of a write.
          if (!String(error).includes('database is locked')) throw new Error(String(error));
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      }
    },
    close: () => sqlite.close(),
  });
  // Tabs talk over a channel named after the account, so each test has its own.
  const local = await openLocalDatabase(basename(directory));
  if (!local) throw new Error('Database failed to open');
  let sync: Sync | undefined;
  const collection = createCollection(
    persistedCollectionOptions<Row, string>({
      id: 'notes',
      getKey: (row) => row.id,
      persistence: local.persistence,
      schemaVersion: 1,
      startSync: true,
      sync: {
        rowUpdateMode: 'partial',
        sync: (params) => {
          sync = params as Sync;
        },
      },
    }),
  );
  const started = async () => {
    await vi.waitFor(() => expect(sync).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await started();

  const position = () =>
    sync?.metadata?.collection.get('electric:resume') as
      | { kind: string; offset?: string; handle?: string }
      | undefined;
  const savePosition = (position: object) =>
    sync?.metadata?.collection.set('electric:resume', { ...position, updatedAt: clock++ });
  const tab = {
    local,
    collection,
    position,
    text: () => collection.get('note')?.text,
    shown: () => {
      const { id, text, pinned } = collection.get('note') ?? {};
      return { id, text, pinned };
    },
    /** What the stream does when its response arrives. Resolves once the change is saved. */
    receive: (offset: string, rows: Row[], { truncate = false, handle = 'shape' } = {}) => {
      if (!sync) throw new Error('Not syncing');
      sync.begin();
      if (truncate) sync.truncate();
      for (const value of rows) sync.write({ type: truncate ? 'insert' : 'update', value });
      savePosition({
        kind: 'resume',
        offset,
        handle,
        shapeId: 'notes',
        requiresTagState: false,
      });
      return Promise.resolve(sync.commit());
    },
    snapshot: () => tab.receive('0_inf', [snapshot], { truncate: true }),
    /** Electric gives up on a stream it cannot resume, and asks for a snapshot next time. */
    fail: () => {
      sync?.begin({ immediate: true });
      savePosition({ kind: 'reset' });
      return Promise.resolve(sync?.commit());
    },
    /** What happens when nothing used the collection for a while, and then something does. */
    restart: async () => {
      await collection.cleanup();
      sync = undefined;
      collection.startSyncImmediate();
      await started();
    },
    close: async () => {
      openTabs.splice(openTabs.indexOf(tab), 1);
      await collection.cleanup();
      await local.destroy(async () => true);
    },
  };
  openTabs.push(tab);
  return tab;
}

/** What a stream does when it starts: goes on from the saved position, or takes a snapshot. */
async function catchUp(tab: Awaited<ReturnType<typeof openTab>>) {
  const position = tab.position();
  const resumes = position?.kind === 'resume' && position.offset;
  if (!resumes) await tab.snapshot();
  for (const { offset, row } of changesAfter(resumes || '0_inf')) {
    await tab.receive(offset, [row], { handle: resumes ? position.handle : undefined });
  }
  return position;
}

/** Loads the page again: rows from the database, then what the server has after its position. */
async function reload() {
  const tab = await openTab();
  await vi.waitFor(() => expect(tab.collection.size).toBe(1));
  const saved = tab.shown();
  const position = await catchUp(tab);
  const shown = tab.shown();
  await tab.close();
  return { saved, position, shown };
}

const newest = { id: 'note', text: 'newest', pinned: true };
const edit = (offset: string) => log.filter((c) => c.offset === offset).map((c) => c.row);

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'throw-tabs-'));
  clock = 1;
  refused = null;
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ keys: async function* () {} }) },
    locks: {
      request: (name: string, options: unknown, callback?: () => Promise<unknown>) => {
        const run = (callback ?? options) as () => Promise<unknown>;
        const turn = (held.get(name) ?? Promise.resolve()).then(run, run);
        held.set(name, turn);
        return turn;
      },
    },
  });
});

afterEach(async () => {
  for (const tab of [...openTabs]) await tab.close();
  rmSync(directory, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function twoTabs() {
  const a = await openTab();
  await a.snapshot();
  const b = await openTab();
  expect(b.text()).toBe('old');
  return { a, b };
}

describe('two tabs saving to one database', () => {
  it('keeps an edit when another tab saves under the same number', async () => {
    const { a, b } = await twoTabs();
    // Both number their write before hearing of the other's.
    await Promise.all([
      a.receive('0_inf', []),
      b.receive('20_0', [...edit('10_0'), ...edit('20_0')]),
    ]);
    await b.receive('20_0', []);
    const { saved, shown } = await reload();
    expect(saved.text).toBe('newest');
    expect(shown).toEqual(newest);
  });

  it('keeps an edit that both tabs save under numbers already taken', async () => {
    const { a, b } = await twoTabs();
    const both = [...edit('10_0'), ...edit('20_0')];
    await Promise.all([b.receive('0_inf', []), a.receive('20_0', both)]);
    await Promise.all([a.receive('20_0', []), b.receive('20_0', both)]);
    await b.receive('20_0', []);
    expect((await reload()).shown).toEqual(newest);
  });

  it('does not put back an older edit that a slow tab saves last', async () => {
    const { a, b } = await twoTabs();
    await b.receive('10_0', edit('10_0'));
    await b.receive('20_0', edit('20_0'));
    await settle();
    await a.receive('10_0', edit('10_0'));
    await a.close();
    await b.receive('20_0', []);
    const { saved, shown } = await reload();
    expect(saved.text).toBe('newest');
    expect(shown).toEqual(newest);
  });

  it('does not move past an edit that another tab’s snapshot took out', async () => {
    const a = await openTab();
    const b = await openTab();
    await a.snapshot();
    await a.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    await settle();
    // Another copy of the shape, from before the edit.
    await b.receive('0_inf', [snapshot], { truncate: true, handle: 'other' });
    await settle();
    await a.receive('30_0', edit('30_0'));
    await b.close();
    await a.close();
    expect((await reload()).shown).toEqual(newest);
  });

  it('never shows an older edit in a tab that already has a newer one', async () => {
    const { a, b } = await twoTabs();
    await b.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    await settle();
    await a.receive('10_0', edit('10_0'));
    await settle();
    expect(b.text()).toBe('newest');
  });

  it('leaves the rows to the next page when another tab’s stream has to start over', async () => {
    const { a, b } = await twoTabs();
    await b.fail();
    await settle();
    for (const { offset, row } of log) await a.receive(offset, [row]);
    expect(a.shown()).toEqual(newest);
    await a.close();
    const { position, shown } = await reload();
    expect(position?.kind).toBe('reset');
    expect(shown).toEqual(newest);
  });

  it('still says where the saved rows are once the log they are from was given up on', async () => {
    const tab = await openTab();
    await tab.snapshot();
    await tab.receive('10_0', edit('10_0'));
    await tab.fail();
    await tab.fail();
    await tab.close();
    const next = await openTab();
    expect(next.position()?.kind).toBe('reset');
    expect(await next.local.rows.savedPosition('notes')).toEqual({
      handle: 'shape',
      offset: '10_0',
    });
  });

  it('keeps saving after its collection restarts from an earlier position', async () => {
    const a = await openTab();
    const b = await openTab();
    await a.snapshot();
    await a.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    await settle();
    await b.receive('0_inf', [snapshot], { truncate: true, handle: 'other' });
    await settle();
    await a.receive('30_0', edit('30_0'));
    await b.close();
    await a.restart();
    await catchUp(a);
    await a.close();
    const { saved, position } = await reload();
    expect({ saved, offset: position?.offset }).toEqual({ saved: newest, offset: '30_0' });
  });

  it('shows only what its own stream brought, whatever a tab on an older build tells it', async () => {
    const { b } = await twoTabs();
    const older = new BroadcastChannel(`tsdb:coord:${basename(directory)}`);
    older.postMessage({
      v: 1,
      dbName: basename(directory),
      collectionId: 'notes',
      senderId: 'older',
      ts: 0,
      payload: {
        type: 'tx:committed',
        term: 1,
        seq: 2,
        txId: 'theirs',
        latestRowVersion: 2,
        requiresFullReload: false,
        changedRows: [{ key: 'note', value: { id: 'note', text: 'theirs' } }],
        deletedKeys: [],
      },
    });
    await settle();
    older.close();
    expect(b.text()).toBe('old');
    await b.receive('20_0', [...edit('10_0'), ...edit('20_0')]);
    expect(b.text()).toBe('newest');
  });
});

describe('a save the database refuses', () => {
  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));

  it('is fetched again by the next visit', async () => {
    const { a, b } = await twoTabs();
    await b.close();
    refused = 'middle';
    await a.receive('10_0', edit('10_0'));
    refused = null;
    // Saved now, it would claim the change that is missing.
    await a.receive('30_0', edit('30_0'));
    await a.close();
    const { saved, position, shown } = await reload();
    expect(saved).toEqual({ id: 'note', text: 'old', pinned: false });
    expect(position?.offset).toBe('0_inf');
    expect(shown).toEqual(newest);
  });

  it('holds up none after its collection restarts', async () => {
    const { a, b } = await twoTabs();
    await b.close();
    refused = 'middle';
    await a.receive('10_0', edit('10_0'));
    refused = null;
    await a.restart();
    await catchUp(a);
    await a.close();
    const { saved, position } = await reload();
    expect({ saved, offset: position?.offset }).toEqual({ saved: newest, offset: '30_0' });
  });
});

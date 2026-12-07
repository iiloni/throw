import type { DatabaseSync } from 'node:sqlite';
import {
  createSQLiteCorePersistenceAdapter,
  decodePersistedStorageKey,
  type PersistedTx,
} from '@tanstack/db-sqlite-persistence-core';
import { beforeEach, expect, it } from 'vitest';
import { sqliteDriver } from '@/test/sqliteDriver';

// The patched adapter applies a synced transaction's rows in a few batched statements (THR-214).
// These tests hold it to the per-row loop it replaced: the same rows, metadata and tombstones.

type Row = { value: Record<string, unknown>; metadata: unknown };
type Mutation = PersistedTx['mutations'][number];

let sqlite: DatabaseSync;
let statements: string[];
let adapter: ReturnType<typeof createSQLiteCorePersistenceAdapter>;
let seq = 0;

beforeEach(() => {
  const node = sqliteDriver();
  sqlite = node.sqlite;
  statements = node.statements;
  adapter = createSQLiteCorePersistenceAdapter({ driver: node.driver, schemaVersion: 1 });
  seq = 0;
});

async function apply(mutations: Mutation[], extra: Partial<PersistedTx> = {}) {
  seq += 1;
  const before = statements.length;
  await adapter.applyCommittedTx('tasks', {
    txId: `tx-${seq}`,
    term: 1,
    seq,
    rowVersion: seq,
    mutations,
    ...extra,
  });
  return statements.length - before;
}

function tableNames() {
  return sqlite
    .prepare(
      `SELECT table_name, tombstone_table_name FROM collection_registry WHERE collection_id = 'tasks'`,
    )
    .get() as { table_name: string; tombstone_table_name: string };
}

function storedRows() {
  const rows = new Map<string, Row>();
  for (const row of sqlite
    .prepare(`SELECT key, value, metadata FROM "${tableNames().table_name}"`)
    .all() as {
    key: string;
    value: string;
    metadata: string | null;
  }[])
    rows.set(String(decodePersistedStorageKey(row.key)), {
      value: JSON.parse(row.value),
      metadata: row.metadata === null ? undefined : JSON.parse(row.metadata),
    });
  return rows;
}

function tombstones() {
  const rows = new Map<string, unknown>();
  for (const row of sqlite
    .prepare(`SELECT key, value FROM "${tableNames().tombstone_table_name}"`)
    .all() as { key: string; value: string }[])
    rows.set(String(decodePersistedStorageKey(row.key)), JSON.parse(row.value));
  return rows;
}

/** The loop `applyCommittedTx` ran before, one mutation at a time, over plain maps. */
function reference(
  rows: Map<string, Row>,
  dead: Map<string, unknown>,
  mutations: Mutation[],
  truncate = false,
) {
  if (truncate) {
    rows.clear();
    dead.clear();
  }
  for (const mutation of mutations) {
    const key = String(mutation.key);
    if (mutation.type === 'delete') {
      rows.delete(key);
      dead.set(key, mutation.value);
      continue;
    }
    const existing = rows.get(key);
    rows.set(key, {
      value:
        mutation.type === 'update' && existing
          ? { ...existing.value, ...mutation.value }
          : mutation.value,
      metadata: mutation.metadataChanged === true ? mutation.metadata : existing?.metadata,
    });
    dead.delete(key);
  }
}

it('inserts, merges updates into stored rows and keeps their metadata', async () => {
  await apply([
    {
      type: 'insert',
      key: 'a',
      value: { id: 'a', title: 'A', done: false },
      metadata: { v: 1 },
      metadataChanged: true,
    },
    {
      type: 'insert',
      key: 'b',
      value: { id: 'b', title: 'B' },
      metadata: { v: 1 },
      metadataChanged: true,
    },
  ]);
  await apply([
    // A partial update merges into the stored value, and keeps its metadata.
    { type: 'update', key: 'a', value: { id: 'a', done: true } },
    // An insert over a stored row replaces the value but still keeps its metadata.
    { type: 'insert', key: 'b', value: { id: 'b', title: 'B2' } },
    // Changed metadata replaces it.
    { type: 'insert', key: 'c', value: { id: 'c' }, metadata: { v: 3 }, metadataChanged: true },
  ]);
  expect(Object.fromEntries(storedRows())).toEqual({
    a: { value: { id: 'a', title: 'A', done: true }, metadata: { v: 1 } },
    b: { value: { id: 'b', title: 'B2' }, metadata: { v: 1 } },
    c: { value: { id: 'c' }, metadata: { v: 3 } },
  });
  expect(tombstones().size).toBe(0);
});

it('deletes rows into tombstones, and clears a tombstone when its key returns', async () => {
  await apply([
    { type: 'insert', key: 'a', value: { id: 'a' } },
    { type: 'insert', key: 'b', value: { id: 'b' } },
  ]);
  await apply([
    { type: 'delete', key: 'a', value: { id: 'a' } },
    { type: 'delete', key: 'missing', value: { id: 'missing' } },
  ]);
  expect([...storedRows().keys()]).toEqual(['b']);
  expect(Object.fromEntries(tombstones())).toEqual({ a: { id: 'a' }, missing: { id: 'missing' } });

  await apply([{ type: 'insert', key: 'a', value: { id: 'a', back: true } }]);
  expect(storedRows().get('a')?.value).toEqual({ id: 'a', back: true });
  expect([...tombstones().keys()]).toEqual(['missing']);
});

it('coalesces several mutations of one key in their order', async () => {
  await apply([
    { type: 'insert', key: 'u', value: { id: 'u', a: 1 }, metadata: 'm', metadataChanged: true },
    { type: 'insert', key: 'd', value: { id: 'd' } },
  ]);
  await apply([
    // update → update merges both into the stored row.
    { type: 'update', key: 'u', value: { id: 'u', b: 2 } },
    { type: 'update', key: 'u', value: { id: 'u', c: 3 } },
    // insert → delete leaves only the tombstone, with the delete's value.
    { type: 'insert', key: 'gone', value: { id: 'gone' } },
    { type: 'delete', key: 'gone', value: { id: 'gone', last: true } },
    // delete → update starts from nothing: no stored value or metadata to keep.
    { type: 'delete', key: 'd', value: { id: 'd' } },
    { type: 'update', key: 'd', value: { id: 'd', fresh: true } },
  ]);
  expect(Object.fromEntries(storedRows())).toEqual({
    u: { value: { id: 'u', a: 1, b: 2, c: 3 }, metadata: 'm' },
    d: { value: { id: 'd', fresh: true }, metadata: undefined },
  });
  expect(Object.fromEntries(tombstones())).toEqual({ gone: { id: 'gone', last: true } });
});

it('replaces everything on a truncate without reading stored rows', async () => {
  await apply([
    { type: 'insert', key: 'old', value: { id: 'old' }, metadata: 1, metadataChanged: true },
    {
      type: 'insert',
      key: 'kept',
      value: { id: 'kept', a: 1 },
      metadata: 1,
      metadataChanged: true,
    },
  ]);
  await apply([{ type: 'delete', key: 'old', value: { id: 'old' } }]);
  const before = statements.length;
  await apply([{ type: 'update', key: 'kept', value: { id: 'kept', b: 2 } }], { truncate: true });
  const run = statements.slice(before);
  expect(run.some((sql) => /SELECT key, value, metadata/.test(sql))).toBe(false);
  expect(Object.fromEntries(storedRows())).toEqual({
    kept: { value: { id: 'kept', b: 2 }, metadata: undefined },
  });
  expect(tombstones().size).toBe(0);
});

it('skips the read when every row brings its own value and metadata', async () => {
  const before = statements.length;
  await apply([
    { type: 'insert', key: 'a', value: { id: 'a' }, metadata: 1, metadataChanged: true },
  ]);
  expect(statements.slice(before).some((sql) => /SELECT key, value, metadata/.test(sql))).toBe(
    false,
  );
});

it('applies a large catch-up in a handful of chunked statements', async () => {
  const count = 650;
  const inserts: Mutation[] = Array.from({ length: count }, (_, index) => ({
    type: 'insert',
    key: `task-${index}`,
    value: { id: `task-${index}`, title: `Task ${index}` },
  }));
  // The first transaction also sets the collection's tables up.
  await apply([]);
  const bookkeeping = await apply([]);
  const insertStatements = await apply(inserts);
  // A read, a write and a tombstone sweep per 200 rows, over the transaction's bookkeeping.
  expect(insertStatements).toBe(bookkeeping + 3 * Math.ceil(count / 200));

  const updates: Mutation[] = Array.from({ length: count }, (_, index) =>
    index % 3 === 0
      ? { type: 'delete', key: `task-${index}`, value: { id: `task-${index}` } }
      : { type: 'update', key: `task-${index}`, value: { id: `task-${index}`, done: true } },
  );
  const updateStatements = await apply(updates);
  // The per-row loop ran 3 statements per update and 2 per delete: 1,733 here.
  const reads = Math.ceil((count - Math.ceil(count / 3)) / 200);
  const deletes = Math.ceil(Math.ceil(count / 3) / 200);
  expect(updateStatements).toBe(bookkeeping + 3 * reads + 2 * deletes);
  const rows = storedRows();
  expect(rows.size).toBe(count - Math.ceil(count / 3));
  expect(rows.get('task-1')?.value).toEqual({ id: 'task-1', title: 'Task 1', done: true });
  expect(tombstones().size).toBe(Math.ceil(count / 3));
});

it('matches the per-row loop over random transactions', async () => {
  let state = 7;
  const random = (n: number) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state % n;
  };
  const rows = new Map<string, Row>();
  const dead = new Map<string, unknown>();
  for (let round = 0; round < 40; round += 1) {
    const mutations: Mutation[] = Array.from({ length: 1 + random(60) }, () => {
      const key = `k${random(25)}`;
      const field = `f${random(4)}`;
      const kind = random(3);
      if (kind === 0) return { type: 'delete', key, value: { id: key, round } };
      const changed = random(2) === 0;
      return {
        type: kind === 1 ? 'insert' : 'update',
        key,
        value: { id: key, [field]: round },
        ...(changed ? { metadata: { round }, metadataChanged: true } : {}),
      };
    });
    const truncate = random(15) === 0;
    reference(rows, dead, mutations, truncate);
    await apply(mutations, { truncate });
    expect(Object.fromEntries(storedRows())).toEqual(Object.fromEntries(rows));
    expect(Object.fromEntries(tombstones())).toEqual(Object.fromEntries(dead));
  }
});

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { persistedCollectionOptions } from '@tanstack/db-sqlite-persistence-core';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import { createCollection, type PendingMutation } from '@tanstack/react-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createCatchUp } from './catchUp';
import { openLocalDatabase } from './localStore';
import { ShapeLogs } from './shapeLog';
import { retryingShape, tryAgainSoon } from './shapeRetry';
import { type TakenStore, TakenWrites } from './takenWrites';

const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./compatibility', () => ({
  serverGivesRows: async () => online,
}));
vi.mock('@tanstack/browser-db-sqlite-persistence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));

type Row = { id: string; text: string };
const ROWS = /^\s*SELECT key, value, metadata, row_version/;
const POSITION = /FROM collection_metadata/;

let sqlite: DatabaseSync;
/** The queries of the device's database that fail, as ones to a damaged file would. */
let broken: RegExp | null;
/** Whether the server would give the rows. */
let online: boolean;
/** Holds the device's rows back from a page that starts, until it is resolved. */
let reading: Promise<void>;
/** How long the device takes over the rows of each collection. */
let slowness: number;
/** Holds back every save but the first of a page, which then never happens: the page closed. */
let savesLeft: number;
/** Of each test its own: Electric's client remembers by it which logs the server no longer has. */
let shapeUrl: string;
let tests = 0;

beforeEach(() => {
  tests += 1;
  shapeUrl = `https://throw.example/${tests}/api/shapes/notes`;
  sqlite = new DatabaseSync(':memory:');
  reading = Promise.resolve();
  slowness = 0;
  broken = null;
  online = true;
  savesLeft = Number.POSITIVE_INFINITY;
  mocks.open.mockImplementation(async () => ({
    execute: async (sql: string, params: readonly unknown[] = []) => {
      if (ROWS.test(sql)) await reading;
      if (ROWS.test(sql) && slowness) await new Promise((resolve) => setTimeout(resolve, slowness));
      if (broken?.test(sql)) throw new Error('database disk image is malformed');
      try {
        return sqlite.prepare(sql).all(...(params as SQLInputValue[]));
      } catch (error) {
        // The real worker passes errors on as text, for an Error of this realm.
        throw new Error(String(error));
      }
    },
    close: () => {},
  }));
  const held = new Map<string, Promise<unknown>>();
  vi.stubGlobal('navigator', {
    onLine: true,
    storage: { getDirectory: async () => ({ keys: async function* () {} }) },
    locks: {
      request: (name: string, options: unknown, callback?: () => Promise<unknown>) => {
        const run = (callback ?? options) as () => Promise<unknown>;
        if (!name.endsWith(':save')) return run();
        if (savesLeft-- <= 0) return new Promise(() => {});
        const turn = (held.get(name) ?? Promise.resolve()).then(run, run);
        held.set(name, turn);
        return turn;
      },
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answer = (offset: string, rows: Row[], operation: 'insert' | 'update') =>
  new Response(
    JSON.stringify([
      ...rows.map((value) => ({
        key: `"public"."notes"/"${value.id}"`,
        value,
        headers: { operation, txids: [1] },
      })),
      { headers: { control: 'up-to-date' } },
    ]),
    {
      headers: {
        'content-type': 'application/json',
        'electric-handle': 'log',
        'electric-offset': offset,
        'electric-schema': '{"id":{"type":"text"},"text":{"type":"text"}}',
        'electric-cursor': offset,
        'electric-up-to-date': '',
      },
    },
  );

/** Opens a page whose stream gets these answers, one after another. */
async function openPage(answers: Array<Response | Promise<Response>>, logs = new ShapeLogs()) {
  const asked: string[] = [];
  /** Which of these had Electric's mark that no cache knows. */
  const marked: boolean[] = [];
  const catchUp = createCatchUp();
  catchUp.watch('notes', logs.of('notes'), true);
  const fetch = catchUp.follow(async (input) => {
    const { searchParams } = new URL(String(input));
    asked.push(searchParams.get('offset') ?? '');
    marked.push(searchParams.has('cache-buster'));
    return answers.shift() ?? new Promise<Response>(() => {});
  });
  const local = await openLocalDatabase('stream-test', (id) => logs.of(id).startOver());
  if (!local) throw new Error('Database failed to open');
  const options = persistedCollectionOptions<Row, string>({
    ...(logs.follow(
      electricCollectionOptions({
        id: 'notes',
        getKey: (row: Row) => row.id,
        shapeOptions: {
          url: shapeUrl,
          fetchClient: logs.fetchFor('notes', fetch),
        },
      } as never),
    ) as object),
    persistence: local.persistence,
    schemaVersion: 1,
    startSync: true,
  } as never);
  const { sync } = options.sync;
  options.sync.sync = logs.startingOver('notes', sync as never) as never;
  const collection = createCollection(options);
  collection.subscribeChanges(() => {});
  return { collection, local, asked, marked, logs, catchUp };
}

/** The note's text in the device's database, and the offset it claims to be from. */
function saved() {
  const table = sqlite
    .prepare("SELECT table_name AS name FROM collection_registry WHERE collection_id = 'notes'")
    .get()?.name;
  const row = sqlite.prepare(`SELECT value FROM ${table}`).get();
  const resume = sqlite
    .prepare("SELECT value FROM collection_metadata WHERE key = 'electric:resume'")
    .get();
  return {
    text: JSON.parse(String(row?.value)).text as string,
    offset: JSON.parse(String(resume?.value)).offset as string,
  };
}

it('claims no rows it has not saved, when more streams while the device is still read', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const page = await openPage([
    answer('10_0', [], 'update'),
    answer('20_0', [{ id: 'a', text: 'new' }], 'update'),
  ]);
  await vi.waitFor(() => expect(page.asked.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  // Closes after its first save.
  savesLeft = 1;
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(saved()).toEqual({ text: 'old', offset: '10_0' });
});

it('says when rows are on screen, without waiting for them to be saved', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const logs = new ShapeLogs();
  const seen: (string | undefined)[] = [];
  let page: Awaited<ReturnType<typeof openPage>> | undefined;
  logs.of('notes').onCaughtUp(async () => {
    await logs.of('notes').shown();
    seen.push(page?.collection.get('a')?.text);
  });
  page = await openPage(
    [answer('10_0', [], 'update'), answer('20_0', [{ id: 'a', text: 'new' }], 'update')],
    logs,
  );
  await vi.waitFor(() => expect(page?.asked.length).toBeGreaterThan(0));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(seen).toEqual([]);
  // The second save never ends.
  savesLeft = 1;
  read();
  await vi.waitFor(() => expect(seen.at(-1)).toBe('new'));
  expect(saved()).toEqual({ text: 'old', offset: '10_0' });
});

it('saves all that streamed while the device was still read', async () => {
  const first = await openPage([answer('0_0', [{ id: 'a', text: 'old' }], 'insert')]);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await first.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  const page = await openPage([
    answer('10_0', [], 'update'),
    answer('20_0', [{ id: 'a', text: 'new' }], 'update'),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'new', offset: '20_0' }));
});

it('saves all that streamed while the device was read again, in a page that stayed open', async () => {
  const answers = [answer('0_0', [{ id: 'a', text: 'old' }], 'insert')];
  const page = await openPage(answers);
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '0_0' }));
  await page.collection.cleanup();

  let read = () => {};
  reading = new Promise((resolve) => {
    read = resolve;
  });
  answers.push(answer('10_0', [], 'update'), answer('20_0', [{ id: 'a', text: 'new' }], 'update'));
  page.collection.startSyncImmediate();
  await new Promise((resolve) => setTimeout(resolve, 50));
  read();
  await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
  await vi.waitFor(() => expect(saved()).toEqual({ text: 'new', offset: '20_0' }));
});

describe('rows that a subquery let into the shape', () => {
  const PLACE = 'workspace-1';
  /** Electric's answer to a shape whose filter has a subquery: each row says what let it in. */
  const tagged = (
    offset: string,
    rows: Row[],
    operation: 'insert' | 'update',
    events: object[] = [],
    txid = 1,
  ) => {
    const messages = [
      ...rows.map((value) => ({
        key: `"public"."notes"/"${value.id}"`,
        value,
        headers: { operation, tags: [PLACE], active_conditions: [true], txids: [txid] },
      })),
      ...events,
      { headers: { control: 'up-to-date' } },
    ];
    return new Response(JSON.stringify(messages), answer(offset, [], operation));
  };
  const left = {
    headers: { event: 'move-out', patterns: [{ pos: 0, value: PLACE }] },
  };
  const resume = () =>
    JSON.parse(
      String(
        sqlite.prepare("SELECT value FROM collection_metadata WHERE key = 'electric:resume'").get()
          ?.value,
      ),
    );

  /** A device with two notes at an offset of its own, whose page has closed. */
  async function visited() {
    const rows = [
      { id: 'a', text: 'old' },
      { id: 'b', text: 'other' },
    ];
    const page = await openPage([tagged('10_0', rows, 'insert')]);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '10_0' }));
    await page.collection.cleanup();
  }

  it('are kept by the next pages, which ask only for what has changed', async () => {
    await visited();
    const page = await openPage([tagged('20_0', [{ id: 'a', text: 'new' }], 'update')]);
    await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
    expect(page.asked[0]).toBe('10_0');
    expect(page.collection.get('b')?.text).toBe('other');
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'new', offset: '20_0' }));
    await page.collection.cleanup();

    // Nothing has changed this time, so Electric's collection has seen no tags.
    const second = await openPage([tagged('30_0', [], 'update')]);
    await vi.waitFor(() => expect(saved().offset).toBe('30_0'));
    expect(second.asked[0]).toBe('20_0');
    // A build that does not look for rows that move out would miss them.
    expect(resume().requiresTagState).toBe(true);
    await second.collection.cleanup();
    const third = await openPage([]);
    await vi.waitFor(() => expect(third.asked[0]).toBe('30_0'));
  });

  it.each([
    ['as the page opens', []],
    ['later', [tagged('15_0', [{ id: 'a', text: 'new' }], 'update')]],
    ['after an answer without changes', [tagged('15_0', [], 'update')]],
  ])('are taken from the server again once some have moved out %s', async (_, before) => {
    await visited();
    const page = await openPage([
      ...before,
      tagged('20_0', [], 'update', [left]),
      tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert'),
    ]);
    await vi.waitFor(() => expect(page.collection.get('c')?.text).toBe('kept'));
    expect(page.asked).toContain('-1');
    expect([...page.collection.keys()]).toEqual(['c']);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'kept', offset: '20_0' }));
    // From here on its collection knows the tags itself.
    expect(page.logs.of('notes').resumed).toBe(false);
  });

  it.each([
    ['nothing has changed', [], () => tagged('20_0', [], 'update'), 'old'],
    ['a row has changed', [], () => tagged('20_0', [{ id: 'a', text: 'new' }], 'update'), 'new'],
    [
      'some have moved out',
      [() => tagged('20_0', [], 'update', [left])],
      () => tagged('20_0', [{ id: 'a', text: 'kept' }], 'insert'),
      'kept',
    ],
  ])(
    'are said to be behind until the last answer is on screen when %s',
    async (_, first, last, text) => {
      await visited();
      const held = Promise.withResolvers<Response>();
      const page = await openPage([...first.map((make) => make()), held.promise]);
      await vi.waitFor(() => expect(page.catchUp.isShown()).toBe(true), { timeout: 3000 });
      held.resolve(last());
      await vi.waitFor(() => expect(page.catchUp.isShown()).toBe(false), {
        timeout: 3000,
        interval: 5,
      });
      expect(page.collection.get('a')?.text).toBe(text);
    },
  );

  it('are taken once, with nothing left over, when the part of an answer before was taken', async () => {
    await visited();
    const part = JSON.stringify([
      {
        key: '"public"."notes"/"a"',
        value: { id: 'a', text: 'new' },
        headers: { operation: 'update', tags: [PLACE], active_conditions: [true] },
      },
    ]);
    const { headers } = answer('15_0', [], 'update');
    headers.delete('electric-up-to-date');
    const page = await openPage([
      // By the time this is in, the device's rows are too.
      tagged('12_0', [{ id: 'b', text: 'newer' }], 'update'),
      new Response(part, { headers }),
      tagged('20_0', [], 'update', [left]),
      tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert'),
    ]);
    await vi.waitFor(() => expect(page.collection.get('c')?.text).toBe('kept'));
    expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
    expect([...page.collection.keys()]).toEqual(['c']);
    expect(page.collection._state.pendingSyncedTransactions).toEqual([]);
  });

  /** The server no longer has the log that the device's rows are from, and names another. */
  const gone = () =>
    new Response('[{"headers":{"control":"must-refetch"}}]', {
      status: 409,
      headers: { 'electric-handle': 'next' },
    });

  /** As if a build that could miss rows that moved out had saved the device's rows. */
  function savedByOlderBuild() {
    const { movesHeard, ...older } = resume();
    expect(movesHeard).toBe(true);
    sqlite
      .prepare("UPDATE collection_metadata SET value = ? WHERE key = 'electric:resume'")
      .run(JSON.stringify(older));
  }

  it.each([
    ['nothing has changed since', '10_0'],
    ['the log has gone on', '20_0'],
  ])(
    'are taken once from the server again when a build that could miss some saved them and %s',
    async (_, offset) => {
      await visited();
      savedByOlderBuild();
      const snapshot = tagged(offset, [{ id: 'c', text: 'kept' }], 'insert');
      // The client takes an answer with the cursor of an earlier one for the browser's cached copy.
      snapshot.headers.set('electric-cursor', 'another');
      const page = await openPage([snapshot]);
      await vi.waitFor(() => expect([...page.collection.keys()]).toEqual(['c']));
      expect(page.asked[0]).toBe('-1');
      await vi.waitFor(() => expect(saved()).toEqual({ text: 'kept', offset }));
      await page.collection.cleanup();
      const next = await openPage([]);
      await vi.waitFor(() => expect(next.asked[0]).toBe(offset));
      expect([...next.collection.keys()]).toEqual(['c']);
    },
  );

  it('are not trusted once a tab with such a build has saved them again', async () => {
    await visited();
    const news = later(tagged('20_0', [{ id: 'a', text: 'new' }], 'update'));
    const page = await openPage([news.waiting]);
    await vi.waitFor(() => expect(page.asked).toEqual(['10_0']));
    savedByOlderBuild();
    news.arrive();
    await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('new'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(saved()).toEqual({ text: 'old', offset: '10_0' });
    expect(resume().movesHeard).toBeUndefined();
    await page.collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect(next.asked[0]).toBe('-1'));
  });

  it('are taken from the server when the log goes as one that has changed is not on the device', async () => {
    await visited();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const read = Promise.withResolvers<void>();
    reading = read.promise;
    const { headers } = answer('15_0', [], 'update');
    headers.delete('electric-up-to-date');
    const part = new Response(
      JSON.stringify([
        {
          key: '"public"."notes"/"missing"',
          value: { id: 'missing', text: 'changed' },
          headers: { operation: 'update', tags: [PLACE], active_conditions: [true] },
        },
      ]),
      { headers },
    );
    const all = (cursor: string) => {
      const answer = tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert');
      answer.headers.set('electric-handle', 'next');
      answer.headers.set('electric-cursor', cursor);
      return answer;
    };
    const page = await openPage([part, gone(), all('1'), all('2')]);
    await vi.waitFor(() => expect(page.asked).toContain('-1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // What came before is looked at only now.
    read.resolve();
    await vi.waitFor(() => expect([...page.collection.keys()]).toEqual(['c']));
    expect(page.collection.status).toBe('ready');
  });

  it('are asked for once, though Electric asks for the same part again before the next start', async () => {
    const stream = new ShapeLogs();
    const position = {
      kind: 'resume',
      offset: '10_0',
      handle: 'log',
      shapeId: 'notes',
      movesHeard: true,
    };
    const startOver = vi.fn();
    stream.of('notes').watch({
      commit: () => true,
      metadata: {
        row: {},
        collection: { get: () => ({ ...position, updatedAt: 1 }), set: () => {} },
      },
    });
    stream.of('notes').startOver = startOver;
    const fetch = stream.fetchFor('notes', async () => tagged('20_0', [], 'update', [left]));
    const url = 'https://throw.example/api/shapes/notes?offset=10_0';
    await expect(fetch(url)).rejects.toThrow('moved out');
    await expect(fetch(url)).resolves.toBeInstanceOf(Response);
    expect(startOver).toHaveBeenCalledTimes(1);
  });

  /** A stream that goes on from the device's rows, without a collection. */
  function goneOn(...given: Response[]) {
    const logs = new ShapeLogs();
    const position = {
      kind: 'resume',
      offset: '10_0',
      handle: 'log',
      shapeId: 'notes',
      movesHeard: true,
    };
    const startOver = vi.fn();
    const start = () =>
      logs.of('notes').watch({
        commit: () => true,
        metadata: { row: {}, collection: { get: () => position, set: () => {} } },
      });
    start();
    logs.of('notes').startOver = startOver;
    const asked = vi.fn(async () => given.shift() ?? expect.unreachable());
    const fetch = logs.fetchFor('notes', asked);
    return { stream: logs.of('notes'), fetch, asked, startOver, start };
  }
  const from = (offset: string) => `${shapeUrl}?offset=${offset}`;

  it('are not passed over when Electric calls off the request whose answer says so', async () => {
    const { stream, fetch, startOver } = goneOn(tagged('20_0', [], 'update', [left]));
    // As it does when the tab is hidden. It asks for the same part again when the tab is back.
    const signal = AbortSignal.abort('pause-stream');
    await expect(fetch(from('10_0'), { signal })).rejects.toThrow('moved out');
    expect(startOver).not.toHaveBeenCalled();
    expect(stream.resumed).toBe(true);
  });

  it('are taken once when another log takes over and names some that moved out', async () => {
    await visited();
    let read = () => {};
    reading = new Promise((resolve) => {
      read = resolve;
    });
    const news = tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert', [
      { headers: { event: 'move-out', patterns: [{ pos: 0, value: 'workspace-2' }] } },
    ]);
    news.headers.set('electric-handle', 'next');
    const page = await openPage([gone(), news]);
    await vi.waitFor(() => expect(page.asked).toContain('-1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    read();
    await vi.waitFor(() => expect([...page.collection.keys()]).toEqual(['c']));
    expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
    // It did not start over, so Electric's client still marks the request that follows a 409.
    expect(page.marked).toEqual([false, true, false]);
    expect(page.logs.of('notes').starts).toBe(1);
    expect(page.logs.of('notes').resumed).toBe(false);
  });

  /** An answer that brings the page no further. After a few, Electric's client reads from the start. */
  const stuck = (offset: string) => {
    const { headers } = answer(offset, [], 'update');
    headers.delete('electric-up-to-date');
    return new Response('[]', { headers });
  };
  const allStuck = (offset: string) => Array.from({ length: 4 }, () => stuck(offset));
  /** All rows of the log that took over, from its start. */
  const allOfNext = () => {
    const all = tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert');
    all.headers.set('electric-handle', 'next');
    return all;
  };
  /** Only the rows of the log that took over are left, on the screen and on the device. */
  async function expectOnlyNext({ collection }: Awaited<ReturnType<typeof openPage>>) {
    await vi.waitFor(() => expect(collection.get('c')?.text).toBe('kept'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect([...collection.keys()]).toEqual(['c']);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'kept', offset: '20_0' }));
  }

  it('go when Electric reads the log from its start again without saying so', async () => {
    await visited();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = await openPage([...allStuck('10_0'), allOfNext(), allOfNext()]);
    await expectOnlyNext(page);
    await page.collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect(next.asked[0]).toBe('20_0'));
    expect([...next.collection.keys()]).toEqual(['c']);
  });

  it('go too when Electric had asked ahead, and passes over the answer that the log is gone', async () => {
    await visited();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The last of these is asked for ahead of time, and is still unused as the client gives up.
    const answers = [stuck('11_0'), ...allStuck('11_0'), gone(), allOfNext(), allOfNext()];
    const page = await openPage(answers);
    await expectOnlyNext(page);
    expect(page.asked.slice(0, 7)).toEqual(['10_0', ...Array(5).fill('11_0'), '-1']);
  });

  it('go too when Electric gives up on answers of a log that it knows is gone', async () => {
    await visited();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // This page hears that the log is gone, and closes before the next one is in.
    const before = await openPage([gone()]);
    await vi.waitFor(() => expect(before.asked).toEqual(['10_0', '-1']));
    await before.collection.cleanup();
    // A proxy still answers from the old log. Electric marks what it asks after such an answer too.
    const page = await openPage([...allStuck('11_0'), allOfNext(), allOfNext()]);
    await expectOnlyNext(page);
    expect(page.asked.slice(0, 5)).toEqual([...Array(4).fill('10_0'), '-1']);
    expect(page.marked.slice(0, 5)).toEqual([false, true, true, true, false]);
  });

  it('are replaced at once when Electric goes by another address than that they were saved from', async () => {
    await visited();
    // The server has moved, so Electric's collection does not use the place, and drops them by itself.
    shapeUrl = shapeUrl.replace('throw.example', 'moved.example');
    const page = await openPage([tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert')]);
    await expectOnlyNext(page);
    expect(page.asked.filter((offset) => offset === '-1')).toHaveLength(1);
    expect(page.logs.of('notes').starts).toBe(1);
  });

  it('are kept when the log is read from its start by a request that was called off', async () => {
    const { stream, fetch, asked, startOver } = goneOn(stuck('15_0'));
    await fetch(from('10_0'));
    // As when the tab is hidden just then. It is asked for again once the tab is back.
    await expect(fetch(from('-1'), { signal: AbortSignal.abort() })).rejects.toThrow('its start');
    expect(asked).toHaveBeenCalledOnce();
    expect(startOver).not.toHaveBeenCalled();
    expect(stream.resumed).toBe(true);
    await expect(fetch(from('-1'))).rejects.toThrow('its start');
    expect(startOver).toHaveBeenCalledOnce();
  });

  it('are looked after again when the collection starts anew before the log that took over is in', async () => {
    const news = () => tagged('20_0', [], 'update', [left]);
    const { fetch, startOver, start } = goneOn(gone(), news(), news());
    await fetch(from('10_0'));
    // An old event of the new log says nothing of the rows that come with it.
    await expect(fetch(`${from('-1')}&cache-buster=1`)).resolves.toBeInstanceOf(Response);
    expect(startOver).not.toHaveBeenCalled();
    start();
    await expect(fetch(from('10_0'))).rejects.toThrow('moved out');
    expect(startOver).toHaveBeenCalledOnce();
  });

  it('go on the device too when another tab has gone on from the same rows', async () => {
    await visited();
    const open = (cursor: string) => {
      const snapshot = tagged('20_0', [{ id: 'c', text: 'kept' }], 'insert');
      // The client takes an answer with the cursor of an earlier one for the browser's cached copy.
      snapshot.headers.set('electric-cursor', cursor);
      return openPage([tagged('20_0', [], 'update', [left]), snapshot]);
    };
    const tabs = [await open('1'), await open('2')];
    for (const { collection } of tabs)
      await vi.waitFor(() => expect([...collection.keys()]).toEqual(['c']));
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'kept', offset: '20_0' }));
    for (const { collection } of tabs) await collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect([...next.collection.keys()]).toEqual(['c']));
    expect(next.asked[0]).toBe('20_0');
  });

  it('stay when a note only quotes such an event', async () => {
    await visited();
    const text = JSON.stringify(left);
    const page = await openPage([tagged('20_0', [{ id: 'a', text }], 'update')]);
    await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe(text));
    expect(page.asked).not.toContain('-1');
  });

  it('are taken from the server again when one that has changed is not on the device', async () => {
    await visited();
    const all = [
      { id: 'a', text: 'old' },
      { id: 'missing', text: 'changed' },
    ];
    const page = await openPage([
      tagged('20_0', [{ id: 'missing', text: 'changed' }], 'update'),
      tagged('30_0', all, 'insert'),
    ]);
    await vi.waitFor(() => expect(page.collection.get('missing')?.text).toBe('changed'));
    expect(page.collection.status).toBe('ready');
    expect(page.asked[0]).toBe('10_0');
    expect(page.asked).toContain('-1');
    await vi.waitFor(() => expect(saved().offset).toBe('30_0'));
  });

  it('show a change the server took when some move out before the device has given its rows', async () => {
    await visited();
    const { on } = keptWrites();
    const first = await openPage([tagged('12_0', [], 'update')]);
    await vi.waitFor(() => expect(saved().offset).toBe('12_0'));
    // This page closes before the change has streamed.
    await on(first).take('mine', 7);
    expect(first.collection.get('a')?.text).toBe('mine');
    await first.collection.cleanup();

    const reads = [Promise.withResolvers<void>(), Promise.withResolvers<void>()] as const;
    reading = reads[0].promise;
    const snapshot = later(tagged('20_0', [{ id: 'a', text: 'mine' }], 'insert', [], 7));
    const page = await openPage([tagged('20_0', [], 'update', [left]), snapshot.waiting]);
    const restored = vi.fn();
    void on(page).writes.restore(undefined, 60_000).then(restored);
    await vi.waitFor(() => expect(page.asked).toEqual(['12_0']));
    await vi.waitFor(() => expect(page.logs.of('notes').resumed).toBe(false));
    // What it was reading is thrown away, and it reads again for the snapshot.
    reading = reads[1].promise;
    reads[0].resolve();
    await vi.waitFor(() => expect(page.asked).toContain('-1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The page opens for editing once this is done.
    expect(restored).not.toHaveBeenCalled();
    reads[1].resolve();
    await vi.waitFor(() => expect(restored).toHaveBeenCalled());
    expect(page.collection.get('a')?.text).toBe('mine');
    const shown = new Set<string | undefined>();
    page.collection.subscribeChanges(() => shown.add(page.collection.get('a')?.text));
    snapshot.arrive();
    await vi.waitFor(() => expect(page.collection.has('b')).toBe(false));
    expect([...shown]).toEqual(['mine']);
  });
});

/** The taken writes of this device, which outlive its pages. */
function keptWrites() {
  const kept = new Map<string, string>();
  const store: TakenStore = {
    take: async (id, value) => void kept.set(id, value),
    all: async () => [...kept].map(([id, value]) => ({ id, value })),
    get: async (id) => kept.get(id) ?? null,
    revise: async (id, revise) => {
      const value = kept.get(id);
      const next = value === undefined ? null : revise(value);
      if (next === null) kept.delete(id);
      else kept.set(id, next);
    },
    forget: async (id, value) => {
      if (value === undefined || kept.get(id) === value) kept.delete(id);
    },
  };
  const on = ({ logs, collection, local }: Awaited<ReturnType<typeof openPage>>) => {
    const writes = new TakenWrites(
      logs,
      { notes: collection as never },
      { store, rows: local.rows },
    );
    /** The server takes a change to the note as this transaction. */
    const take = async (text: string, txid: number, type = 'update') => {
      const mutation = {
        type,
        key: 'a',
        globalKey: 'KEY::notes/a',
        modified: { id: 'a', text },
        original: { id: 'a', text: 'old' },
        changes: { text },
        collection,
        optimistic: true,
        mutationId: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as PendingMutation;
      const sentAt = await writes.placeOf('notes');
      await writes.take('w', [{ mutation, txid, sentAt }]);
      writes.show('w');
    };
    return { writes, take };
  };
  return { kept, on };
}
/** An answer that arrives when it is let. */
function later(response: Response) {
  let arrive = () => {};
  const waiting = new Promise<Response>((resolve) => {
    arrive = () => resolve(response);
  });
  return { waiting: waiting as unknown as Response, arrive };
}

describe('a note the server took before the first snapshot came', () => {
  /** Electric's first answer. It has the transactions before this one. */
  const snapshot = (next: string, rows: Row[]) => {
    const end = { control: 'snapshot-end', xmin: next, xmax: next, xip_list: [] };
    const messages = [
      ...rows.map((value) => ({ key: value.id, value, headers: { operation: 'insert' } })),
      { headers: end },
      { headers: { control: 'up-to-date' } },
    ];
    const { headers } = answer('0_0', [], 'insert');
    // The client takes an answer with the cursor of an earlier one for the browser's cached copy.
    headers.set('electric-cursor', next);
    return new Response(JSON.stringify(messages), { headers });
  };

  it.each([
    ['stays until it streams when that is from before it', '7', [], 1],
    ['is left to the rows when that has it', '8', [{ id: 'a', text: 'newer' }], 0],
  ])('%s', async (_, next, rows, left) => {
    const { kept, on } = keptWrites();
    const first = later(snapshot(next, rows));
    const page = await openPage([first.waiting]);
    await on(page).take('mine', 7, 'insert');
    expect(JSON.parse(kept.get('w') ?? '').sent[0].sentAt).toBeNull();
    expect(page.collection.get('a')?.text).toBe('mine');
    first.arrive();
    await vi.waitFor(() => expect(page.collection.status).toBe('ready'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(page.collection.get('a')?.text).toBe(rows[0]?.text ?? 'mine');
    expect(kept.size).toBe(left);
    if (left)
      expect(JSON.parse(kept.get('w') ?? '').sent[0].sentAt).toMatchObject({ handle: 'log' });
  });
});

it('waits its turn for the device’s rows while the database reads other collections', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const warn = vi.spyOn(console, 'warn');
  slowness = 6000;
  const local = await openLocalDatabase('stream-test');
  const read = vi.fn();
  const reads = ['one', 'two', 'three', 'four'].map((collectionId) =>
    local?.persistence
      .resolvePersistenceForCollection?.({
        collectionId,
        mode: 'sync-present',
        schemaVersion: 1,
      })
      .adapter.loadSubset(collectionId, {}),
  );
  void Promise.all(reads).then(read);
  await vi.advanceTimersByTimeAsync(23_000);
  expect(read).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2000);
  expect(read).toHaveBeenCalledOnce();
  expect(warn).not.toHaveBeenCalled();
});

describe('when the device’s rows cannot be read', () => {
  const news = () => [
    answer('30_0', [{ id: 'a', text: 'new' }], 'insert'),
    answer('40_0', [{ id: 'a', text: 'newest' }], 'update'),
  ];
  /** A device that has a note, at an offset of its own. */
  async function visited() {
    const page = await openPage([answer('10_0', [{ id: 'a', text: 'old' }], 'insert')]);
    await vi.waitFor(() => expect(saved()).toEqual({ text: 'old', offset: '10_0' }));
    await page.collection.cleanup();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  }

  it.each([
    ['rows', ROWS],
    ['position', POSITION],
  ])('takes them from the server if its %s fail to load, and saves none', async (_, query) => {
    await visited();
    broken = query;
    const page = await openPage(
      query === ROWS ? [answer('20_0', [], 'update'), ...news()] : news(),
    );
    await vi.waitFor(() => expect(page.collection.get('a')?.text).toBe('newest'));
    expect(page.collection.status).toBe('ready');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(saved()).toEqual({ text: 'old', offset: '10_0' });

    // The next page reads them and goes on from there.
    broken = null;
    await page.collection.cleanup();
    const next = await openPage([]);
    await vi.waitFor(() => expect(next.collection.get('a')?.text).toBe('old'));
    expect(next.asked[0]).toBe('10_0');
  });

  describe('for a long time', () => {
    beforeEach(async () => {
      await visited();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      reading = new Promise(() => {});
    });

    it('takes them from the server, and saves none', async () => {
      const page = await openPage([answer('20_0', [], 'update'), ...news()]);
      await vi.advanceTimersByTimeAsync(9000);
      expect(page.asked).toEqual(['10_0']);
      await vi.advanceTimersByTimeAsync(5000);
      expect(page.collection.get('a')?.text).toBe('newest');
      expect(page.collection.status).toBe('ready');
      expect(saved()).toEqual({ text: 'old', offset: '10_0' });
    });

    it('waits on without a server, and shows them when they come', async () => {
      let read = () => {};
      reading = new Promise((resolve) => {
        read = resolve;
      });
      online = false;
      const page = await openPage([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(page.collection.size).toBe(0);
      read();
      await vi.advanceTimersByTimeAsync(100);
      expect(page.collection.get('a')?.text).toBe('old');
    });
  });
});

it('holds a stream that has caught up until its rows are loaded, also while it is retried', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(1);
  try {
    const logs = new ShapeLogs();
    let loaded = () => {};
    logs.of('tasks').hydrated = new Promise((resolve) => {
      loaded = resolve;
    });
    let reachable = false;
    const fetcher = vi.fn<typeof fetch>(async () => {
      if (!reachable) throw new TypeError('Failed to fetch');
      return new Response('[]', { headers: { 'electric-up-to-date': '' } });
    });
    const fetchShape = logs.fetchFor('tasks', retryingShape(fetcher));
    const url = 'https://throw.example/api/shapes/tasks';
    // Its first request is retried although the rows are not loaded yet.
    const first = fetchShape(url);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetcher).toHaveBeenCalledTimes(2);
    reachable = true;
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(1000);
    expect((await first).status).toBe(200);
    // It has caught up, so nothing makes the next one go before they are.
    fetcher.mockClear();
    const next = fetchShape(url);
    tryAgainSoon();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetcher).not.toHaveBeenCalled();
    loaded();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect((await next).status).toBe(200);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
});

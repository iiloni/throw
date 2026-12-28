import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

// A change that reached the server while its answer was lost, which is sent again (ADR 0002). The
// device's database and its outbox are real, and outlive the pages these tests open.

const USER = 'user-1';
const COMMENT = '0199a0a0-0000-7000-8000-00000000000a';
const PARENT = '0199a0a0-0000-7000-8000-00000000000d';
const OTHERS = ['0199a0a0-0000-7000-8000-00000000000b', '0199a0a0-0000-7000-8000-00000000000c'];

const mocks = vi.hoisted(() => ({
  updateComment: vi.fn<(id: string, body: object) => Promise<unknown>>(),
  open: vi.fn<() => Promise<unknown>>(),
  close: () => {},
}));

vi.mock('sonner', () => ({ toast: { error: vi.fn() } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `throw-account-removed:${userId}`,
  pageAccountGone: () => false,
}));
vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  return { ...module, api: { ...module.api, updateComment: mocks.updateComment } };
});
vi.mock('@tanstack/offline-transactions', async (original) => {
  const module = await original<typeof import('@tanstack/offline-transactions')>();
  const startOfflineExecutor: typeof module.startOfflineExecutor = (config) => {
    const executor = module.startOfflineExecutor(config);
    mocks.close = () => executor.dispose();
    return executor;
  };
  return { ...module, startOfflineExecutor };
});
vi.mock('@tanstack/browser-db-sqlite-persistence', async (original) => ({
  ...(await original<typeof import('@tanstack/browser-db-sqlite-persistence')>()),
  openBrowserWASQLiteOPFSDatabase: mocks.open,
}));
vi.mock('./shapeFetch', () => {
  const pending = () => new Promise<Response>(() => {});
  const shapeFetch = async (input: string | URL) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith('/comments')) return pending();
    if (url.searchParams.get('offset') !== '-1')
      return new Promise<Response>((resolve) => {
        ask = resolve;
      });
    return answer('10_0', 'insert', 'old', [], [COMMENT, ...OTHERS]);
  };
  return {
    shapeFetch,
    attachmentsShapeFetch: pending,
    commentReactionsShapeFetch: pending,
    commentReadsShapeFetch: pending,
    githubLinksShapeFetch: pending,
    githubReleasesShapeFetch: pending,
    linkPreviewsShapeFetch: pending,
    notificationsShapeFetch: pending,
    projectIconsShapeFetch: pending,
    remindersShapeFetch: pending,
  };
});

// Each opens the app anew, and waits for tries that are a second or more apart.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const waitFor = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000 });

let ask: ((response: Response) => void) | null = null;
let cursor = 1;

const at = (offset: string) => ({ handle: 'log', offset });
const paragraph = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

function answer(offset: string, operation: string, text: string, txids: number[], ids = [COMMENT]) {
  const row = {
    workspace_id: PARENT,
    project_id: PARENT,
    task_id: PARENT,
    user_id: USER,
    via_token_name: null,
    via_agent_id: null,
    reply_to_id: null,
    body: JSON.stringify(paragraph(text)),
    created_at: '2026-01-01 00:00:00+00',
    edited_at: null,
  };
  const messages = [
    ...ids.map((id) => ({
      key: `"${id}"`,
      value: { id, ...row },
      headers: { operation, txids },
    })),
    { headers: { control: 'up-to-date' } },
  ];
  return new Response(JSON.stringify(messages), {
    headers: {
      'content-type': 'application/json',
      'electric-handle': 'log',
      'electric-offset': offset,
      // Electric's client takes one it has seen, also on an earlier page, for a cached answer.
      'electric-cursor': String(cursor++),
      'electric-up-to-date': '',
      'electric-schema': JSON.stringify({
        body: { type: 'jsonb' },
        created_at: { type: 'timestamptz' },
        edited_at: { type: 'timestamptz' },
      }),
    },
  });
}

/** What these transactions left of the comment reaches the page. */
async function stream(offset: string, text: string, ...txids: number[]) {
  await waitFor(() => expect(ask).not.toBeNull());
  const respond = ask;
  ask = null;
  respond?.(answer(offset, 'update', text, txids));
  await waitFor(() => expect(streamed()).toBe(text));
}

let directory: string;
/** The test's own connection, and one for each page. */
let database: DatabaseSync;
const connections: DatabaseSync[] = [];
function connect() {
  const connection = new DatabaseSync(join(directory, 'device.sqlite'));
  connections.push(connection);
  return connection;
}
/** How far along the log the rows are that the next page starts with. */
function savedOffset() {
  const saved = database
    .prepare(`SELECT value FROM collection_metadata WHERE key = 'electric:resume'`)
    .all()
    .map(({ value }) => z.looseObject({ offset: z.string() }).parse(JSON.parse(String(value))));
  return saved[0]?.offset;
}

/** Another tab saves more of the log. This page saves nothing while a change to the comments waits. */
const saveElsewhere = (offset: string) =>
  database
    .prepare(
      `UPDATE collection_metadata SET value = json_set(value, '$.offset', ?)
       WHERE key = 'electric:resume'`,
    )
    .run(offset);

let lib: typeof import('./collections');

/** Opens the app, as a page that loads does. */
async function load() {
  vi.resetModules();
  mocks.close();
  ask = null;
  lib = await import('./collections');
  lib.commentsCollection.subscribeChanges(() => {});
  await lib.commentsCollection.stateWhenReady();
  await waitFor(() => expect(savedOffset()).toBeDefined());
}

const textOf = (comment: unknown) =>
  z
    .object({ body: z.tuple([z.object({ content: z.tuple([z.object({ text: z.string() })]) })]) })
    .parse(comment).body[0].content[0].text;
const text = () => textOf(lib.commentsCollection.get(COMMENT));
/** The comment as it has streamed, also while that waits to be shown. */
const streamed = () => {
  const { syncedData, pendingSyncedTransactions } = lib.commentsCollection._state;
  const waiting = pendingSyncedTransactions.flatMap(({ operations }) =>
    operations.flatMap((each) => ('value' in each ? [each.value] : [])),
  );
  return textOf(waiting.at(-1) ?? syncedData.get(COMMENT));
};
const edit = (to: string) =>
  lib.write(() =>
    lib.commentsCollection.update(COMMENT, (draft) => {
      Object.assign(draft, { body: paragraph(to) });
    }),
  );
const store = async () => (await import('./localStore')).createOutboxStorage(USER);
const queued = async () => {
  const outbox = await store();
  const keys = (await outbox.keys()).filter((key) => key.startsWith('tx:'));
  return Promise.all(keys.map(async (key) => ({ key, value: (await outbox.get(key)) ?? '' })));
};
const sentSchema = z.object({
  sent: z.array(z.object({ txid: z.number(), sentAt: z.unknown() })),
});
/** What the device keeps as taken. */
const kept = async () =>
  ((await (await store()).taken?.all()) ?? []).map(
    ({ value }) => sentSchema.parse(JSON.parse(value)).sent,
  );
const tries = () => mocks.updateComment.mock.calls.length;
const lose = () => Promise.reject(new TypeError('Failed to fetch'));
/** The app hears of its connection again, and does not wait for its next try. */
const retry = () => window.dispatchEvent(new Event('online'));
const isSent = () => waitFor(async () => expect(await queued()).toEqual([]));
/** The first try of the only queued write has failed, and the outbox knows. */
const isLost = () =>
  waitFor(async () => {
    const [write, ...others] = await queued();
    expect(others).toEqual([]);
    expect(write?.value).toContain('"retryCount":1');
  });

/** One edit whose first try is lost, and that waits for the next. */
async function loseEdit() {
  mocks.updateComment.mockImplementationOnce(lose);
  edit('mine').isPersisted.promise.catch(() => {});
  await isLost();
}
/** From here on the server says that it has the change. */
const hasIt = (more: object = { appliedTxid: 7 }) =>
  mocks.updateComment.mockResolvedValue({ txid: null, ...more });

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  directory = mkdtempSync(join(tmpdir(), 'throw-lost-'));
  database = connect();
  mocks.open.mockImplementation(async () => {
    const connection = connect();
    return {
      execute: async (statement: string, params: readonly unknown[] = []) => {
        try {
          return connection.prepare(statement).all(...(params as SQLInputValue[]));
        } catch (error) {
          // Node's own errors are not the page's `Error`, which the package looks for.
          throw new Error(String(error));
        }
      },
    };
  });
  // No other tab is open. Saves still take turns.
  const turns = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: unknown, callback?: (lock: object) => unknown) => {
        const run = () => ((callback ?? options) as (lock: object) => unknown)({});
        if (name.startsWith('throw-outbox-')) return Promise.resolve(run());
        const turn = (turns.get(name) ?? Promise.resolve()).then(run, run);
        turns.set(name, turn);
        return turn;
      },
      query: async () => ({ held: [] }),
    },
  });
  mocks.updateComment.mockReset();
  await load();
});
afterEach(() => {
  mocks.close();
  for (const connection of connections.splice(0)) connection.close();
  rmSync(directory, { recursive: true, force: true });
  Reflect.deleteProperty(navigator, 'locks');
  vi.unstubAllGlobals();
});

it('is kept and shown until its own transaction streams', async () => {
  await loseEdit();
  hasIt();
  retry();
  await isSent();
  expect(text()).toBe('mine');
  expect(await kept()).toEqual([[{ txid: 7, sentAt: at('10_0') }]]);

  await stream('12_0', 'theirs, before', 6);
  expect(text()).toBe('mine');
  await stream('13_0', 'mine', 7);
  await waitFor(async () => expect(await kept()).toEqual([]));
  await stream('14_0', 'theirs, after', 8);
  expect(text()).toBe('theirs, after');
});

it('does not come back over newer text that streamed before the next try', async () => {
  await loseEdit();
  await stream('12_0', 'mine', 7);
  await stream('13_0', 'theirs', 8);
  hasIt();
  retry();
  await isSent();
  await waitFor(() => expect(text()).toBe('theirs'));
  await waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('theirs');
});

it('leaves it to the rows of a page that starts further along, which may have it', async () => {
  await loseEdit();
  saveElsewhere('15_0');
  hasIt();
  await load();
  await isSent();
  await waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('old');
});

it.each([
  ['after the first try failed', lose, isLost],
  // The page never hears how it went, so nothing of it is stored after.
  [
    'during the first try',
    () => new Promise(() => {}),
    () => waitFor(() => expect(tries()).toBe(1)),
  ],
])('is kept by the next page when the app closes %s', async (_, first, until) => {
  mocks.updateComment.mockImplementationOnce(first);
  edit('mine').isPersisted.promise.catch(() => {});
  await until();
  hasIt();
  await load();
  await isSent();
  expect(text()).toBe('mine');
  expect(await kept()).toEqual([[{ txid: 7, sentAt: at('10_0') }]]);
});

it('counts from its own first try when it waited for an edit before it', async () => {
  mocks.updateComment.mockResolvedValueOnce({ txid: 5 }).mockImplementationOnce(lose);
  edit('mine').isPersisted.promise.catch(() => {});
  await waitFor(() => expect(tries()).toBe(1));
  edit('mine, more').isPersisted.promise.catch(() => {});
  await stream('12_0', 'mine', 5);
  await isLost();
  // The next page starts with the first edit, which the second is newer than.
  saveElsewhere('12_0');
  hasIt();
  await load();
  await isSent();
  expect(text()).toBe('mine, more');
  await waitFor(async () => expect(await kept()).toEqual([[{ txid: 7, sentAt: at('12_0') }]]));
});

it('keeps every part of a write that one transaction changed again since', async () => {
  const applied = { txid: null, appliedTxid: 7 };
  mocks.updateComment.mockResolvedValueOnce(applied).mockImplementationOnce(lose);
  const write = lib.write(() => {
    for (const id of [COMMENT, ...OTHERS])
      lib.commentsCollection.update(id, (draft) => {
        Object.assign(draft, { body: paragraph('mine') });
      });
  });
  write.isPersisted.promise.catch(() => {});
  await waitFor(async () => expect(await kept()).toHaveLength(1));
  await isLost();
  mocks.updateComment.mockResolvedValueOnce(applied).mockImplementation(lose);
  retry();
  await waitFor(() => expect(tries()).toBe(4));
  await waitFor(async () => expect(await kept()).toHaveLength(2));
  await load();
  for (const id of [COMMENT, ...OTHERS])
    expect(textOf(lib.commentsCollection.get(id))).toBe('mine');
});

it.each([
  ['an older server that does not name its transaction', {}],
  ['a transaction that is no number', { appliedTxid: '7' }],
])('is left to the rows after an answer of %s', async (_, more) => {
  await loseEdit();
  hasIt(more);
  retry();
  await isSent();
  expect(await kept()).toEqual([]);
  await waitFor(() => expect(text()).toBe('old'));
});

it('is sent by a newer app as an older one queued it, and left to the rows', async () => {
  await loseEdit();
  const [write] = await queued();
  if (!write) throw new Error('Nothing is queued');
  const stored = JSON.parse(write.value);
  delete stored.metadata.places;
  await (await store()).set(write.key, JSON.stringify(stored));
  hasIt();
  await load();
  await isSent();
  // The same request, so that the server knows it again.
  const [first, second] = mocks.updateComment.mock.calls;
  expect(second).toEqual(first);
  await waitFor(async () => expect(await kept()).toEqual([]));
  expect(text()).toBe('old');
});

it('is queued with nothing new but places in a log, which an older app passes over', async () => {
  await loseEdit();
  const [write] = await queued();
  const { metadata } = z.object({ metadata: z.unknown() }).parse(JSON.parse(write?.value ?? ''));
  expect(metadata).toEqual({ quiet: false, places: { comments: at('10_0') } });
});

import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { RELOAD_MS } from './outboxLeader';

// A device that is full, or whose storage fails, while the server takes its changes (ADR 0002). The
// outbox is the real one, in IndexedDB, and outlives the pages these tests open.

const USER = 'user-1';
const OUTBOX = `throw-outbox-${USER}`;
const MARK = `throw-account-removed:${USER}`;
const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  /** Every request, by the name of the API's function. */
  request: vi.fn<(name: string, ...args: unknown[]) => Promise<unknown>>(),
  /** Ends the page that is open: one that closed sends nothing more. */
  close: () => {},
  /** Answers the requests for more of the tags. */
  tags: null as null | (() => Promise<Response>),
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `throw-account-removed:${userId}`,
  pageAccountGone: () => false,
}));
vi.mock('./shapeFetch', () => {
  const pending = () => new Promise<Response>(() => {});
  return {
    shapeFetch: (input: string | URL) =>
      (new URL(String(input)).pathname.endsWith('/tags') && mocks.tags?.()) || pending(),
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
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  // Has no rows, but lets the outbox keep what the server has taken.
  openLocalDatabase: async () => ({
    persistence: {
      adapter: {
        loadSubset: async () => [],
        loadCollectionMetadata: async () => [],
        applyCommittedTx: async () => {},
        ensureIndex: async () => {},
      },
    },
    rows: { savedPosition: async () => null, isBehind: () => false },
    whileAnswering: (work: Promise<void>) => work,
    destroy: async () => {},
  }),
}));
vi.mock('@tanstack/offline-transactions', async (original) => {
  const module = await original<typeof import('@tanstack/offline-transactions')>();
  const startOfflineExecutor: typeof module.startOfflineExecutor = (config) => {
    const executor = module.startOfflineExecutor(config);
    mocks.close = () => executor.dispose();
    return executor;
  };
  return { ...module, startOfflineExecutor };
});
vi.mock('./api', async (original) => {
  const module = await original<typeof import('./api')>();
  const api = Object.fromEntries(
    Object.keys(module.api).map((name) => [
      name,
      (...args: unknown[]) => mocks.request(name, ...args),
    ]),
  );
  return { ...module, api };
});

type Lock = (lock: object | null) => unknown;
/** Whether another tab has the outbox, and how this one hears that it has gone. */
let isTaken = false;
let inLine: Lock[] = [];
/** The other locks that the open page holds. The browser lets go of them with it. */
let held = new Set<string>();

let collections: typeof import('./collections');
let status: typeof import('./syncStatus');

/** What the page listens to, which would otherwise outlive it here. */
let listening = new AbortController();
for (const target of [window, document]) {
  const addEventListener = target.addEventListener.bind(target);
  target.addEventListener = (type: string, listener: EventListenerOrEventListenerObject) =>
    addEventListener(type, listener, { signal: listening.signal });
}

/** Opens the app, as a page that loads does. */
async function load() {
  mocks.close();
  const now = Date.now();
  vi.clearAllTimers();
  // Clearing them also sets the clock back, and writes are sent by when they were made.
  vi.setSystemTime(now);
  listening.abort();
  listening = new AbortController();
  held = new Set();
  vi.resetModules();
  status = await import('./syncStatus');
  collections = await import('./collections');
  await pass(1);
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const lost = () => Promise.reject(new TypeError('Failed to fetch'));
const done = { txid: null };
/** The device's outbox, as a page of its own would open it. */
const outbox = async () =>
  (await vi.importActual<typeof import('./localStore')>('./localStore')).createOutboxStorage(USER);
/** The queued writes that the device has. */
const stored = async () => (await (await outbox()).keys()).filter((key) => key.startsWith('tx:'));
const taken = async () => (await (await outbox()).taken?.all()) ?? [];
/** What another tab would count as unsent. */
const unsent = async () => (await import('./localStore')).queuedWriteIds(USER);
const pending = () => status.getSyncStatus().pending;
const sent = () => mocks.request.mock.calls.map(([name]) => name);

const uuid = (last: string) => `019bd4c0-0000-7000-8000-${last.padStart(12, '0')}`;
const id = uuid('1');
const project = uuid('a');
const tag = (name: string, key = id) => ({
  id: key,
  workspaceId: uuid('b'),
  projectId: project,
  name,
  parentId: null,
  icon: null,
  color: null,
  position: null,
});

/** Puts a tag in the collection as if the server had it, or takes it out. */
const sync = (name: string | undefined) => {
  const { _state } = collections.tagsCollection as unknown as {
    _state: { syncedData: Map<string, object>; recomputeOptimisticState(all: boolean): void };
  };
  if (name === undefined) _state.syncedData.delete(id);
  else _state.syncedData.set(id, tag(name));
  _state.recomputeOptimisticState(true);
};

async function write(mutate: () => void) {
  const transaction = collections.write(mutate);
  transaction.isPersisted.promise.catch(() => {});
  // They are sent by when they were made.
  await pass(1);
  return transaction;
}
const create = (name: string, key = id) =>
  write(() => collections.tagsCollection.insert(tag(name, key)));
const change = (changes: Partial<ReturnType<typeof tag>> | { icon: string }) =>
  write(() => collections.tagsCollection.update(id, (draft) => void Object.assign(draft, changes)));
const rename = (name: string) => change({ name });
const remove = () => write(() => collections.tagsCollection.delete(id));

/** The device does none of these from now on. Returns what ends that. */
function refuse(...what: ('put' | 'delete')[]) {
  const spies = what.map((method) =>
    vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore) {
      this.transaction.abort();
      throw new DOMException('Full', 'QuotaExceededError');
    } as never),
  );
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
}
/** Another tab marks the account as signing out, or takes the mark away. */
function setMark(mark: string | null) {
  if (mark === null) localStorage.removeItem(MARK);
  else localStorage.setItem(MARK, mark);
  window.dispatchEvent(new StorageEvent('storage', { key: MARK, storageArea: localStorage }));
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ min: 1, max: 1 })));
  localStorage.clear();
  isTaken = false;
  inLine = [];
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: async (name: string, options: { ifAvailable?: boolean } | Lock, last?: Lock) => {
        const run = last ?? (options as Lock);
        if (name === OUTBOX) {
          if ((options as { ifAvailable?: boolean }).ifAvailable) return run(isTaken ? null : {});
          inLine.push(run);
          return new Promise(() => {});
        }
        const mine = held;
        mine.add(name);
        try {
          return await run({});
        } finally {
          mine.delete(name);
        }
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    },
  });
  mocks.toast.mockReset();
  mocks.request.mockReset().mockResolvedValue(done);
  await load();
});
afterEach(() => {
  mocks.close();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Each loads the app several times, which takes long on a busy machine.
describe('what the server has after the next start', { timeout: 30_000 }, () => {
  /** The server's tags, by last write wins. */
  const rows = new Map<string, string>();
  /** The answer to a change it takes: with a transaction the device keeps it as taken. */
  let answer: object = done;
  const named = z.looseObject({ id: z.string().optional(), name: z.string().optional() });
  async function server(name: string, first: unknown, second?: unknown) {
    const { ApiError } = await import('./api');
    if (name === 'createTag') {
      const { id: key = '', name: value = '' } = named.parse(first);
      // One it has stays as it is.
      if (!rows.has(key)) rows.set(key, value);
      return answer;
    }
    const key = String(first);
    if (name === 'deleteTag') {
      rows.delete(key);
      return answer;
    }
    if (!rows.has(key)) throw new ApiError(404, 'Tag not found', false, undefined, true);
    rows.set(key, named.parse(second).name ?? '');
    return answer;
  }

  type Case = {
    /** The name of the tag before, which the device has too. */
    exists?: string;
    first: () => Promise<unknown>;
    second?: () => Promise<unknown>;
    theirs?: () => void;
  };
  /**
   * The device is full as the first change gets through, and has room again as the second is sent, as
   * the second is made a few minutes later, when something wakes the outbox, by itself later, or only
   * once the page has closed. In the first two the page closes soon after the second is through.
   */
  async function run(when: string, { exists, first, second, theirs }: Case) {
    rows.clear();
    if (exists !== undefined) {
      rows.set(id, exists);
      sync(exists);
    }
    let go = () => {};
    const going = new Promise<void>((resolve) => {
      go = resolve;
    });
    mocks.request.mockReset().mockImplementation(server);
    mocks.request.mockImplementationOnce(async (...asked) => {
      await going;
      return server(...(asked as [string, unknown]));
    });
    const isLate = when === 'as the second is made later';
    await first();
    if (!isLate) await second?.();
    await pass(10);
    expect(await stored()).toHaveLength(second && !isLate ? 2 : 1);
    const empty = refuse('put', 'delete');
    if (when === 'as the second is sent')
      mocks.request.mockImplementationOnce(async (...asked) => {
        empty();
        return server(...(asked as [string, unknown]));
      });
    go();
    await pass(isLate ? 200_000 : 500);
    if (isLate) {
      // The rows have streamed by then.
      sync(rows.get(id));
      empty();
      await second?.();
    }
    theirs?.();
    if (when === 'before something wakes the outbox') {
      empty();
      window.dispatchEvent(new Event('online'));
    }
    if (when === 'later') empty();
    if (when === 'later') await pass(60_000);
    else if (when === 'before something wakes the outbox') await pass(5000);
    else await pass(100);
    empty();
    await load();
    if (exists !== undefined) sync(exists);
    await pass(1000);
    expect(await stored()).toEqual([]);
    return Object.fromEntries(rows);
  }

  describe.each([
    ['', done],
    [', keeping them as taken', { txid: null, appliedTxid: 7 }],
  ])('that took the changes%s', (_, given) => {
    beforeEach(() => {
      answer = given;
    });

    describe.each([
      'as the second is sent',
      'as the second is made later',
      'before something wakes the outbox',
      'later',
      'only for the next page',
    ])('with room again %s', (when) => {
      it('is the newer of two names of a tag', async () => {
        const after = await run(when, {
          exists: 'Old',
          first: () => rename('First'),
          second: () => rename('Second'),
        });
        expect(after).toEqual({ [id]: 'Second' });
      });

      it('is nothing of a tag that was made and then deleted', async () => {
        const after = await run(when, { first: () => create('New'), second: remove });
        expect(after).toEqual({});
      });

      it('is the tag that was made anew after it was deleted', async () => {
        const after = await run(when, {
          exists: 'Old',
          first: remove,
          second: () => create('Again'),
        });
        expect(after).toEqual({ [id]: 'Again' });
      });
    });

    describe.each(['before something wakes the outbox', 'later'])('with room again %s', (when) => {
      it('is a newer name from another device', async () => {
        const after = await run(when, {
          exists: 'Old',
          first: () => rename('First'),
          theirs: () => rows.set(id, 'Theirs'),
        });
        expect(after).toEqual({ [id]: 'Theirs' });
      });

      it('is nothing of a tag that another device deleted', async () => {
        const after = await run(when, {
          first: () => create('New'),
          theirs: () => rows.delete(id),
        });
        expect(after).toEqual({});
      });
    });
  });

  it('is the older name over another device’s if there was no room until then: a known limit', async () => {
    answer = done;
    const after = await run('only for the next page', {
      exists: 'Old',
      first: () => rename('First'),
      theirs: () => rows.set(id, 'Theirs'),
    });
    expect(after).toEqual({ [id]: 'First' });
  });

  it('is the newer name when another tab takes the outbox over', async () => {
    answer = done;
    rows.clear();
    rows.set(id, 'Old');
    sync('Old');
    mocks.request.mockReset().mockImplementation(server);
    const empty = refuse('delete');
    await rename('First');
    await rename('Second');
    await pass(100);
    expect(rows.get(id)).toBe('Second');
    expect(await stored()).toHaveLength(2);
    isTaken = true;
    await load();
    sync('Old');
    empty();
    mocks.request.mockClear();
    isTaken = false;
    inLine.shift()?.({});
    await pass(RELOAD_MS + 1000);
    expect(mocks.request.mock.calls.map(([, , body]) => body)).toEqual([
      { name: 'First' },
      { name: 'Second' },
    ]);
    expect(Object.fromEntries(rows)).toEqual({ [id]: 'Second' });
    expect(await stored()).toEqual([]);
  });
});

describe('a device that cannot store how a try went', { timeout: 30_000 }, () => {
  const [second, third] = [uuid('2'), uuid('3')];
  const names = () => [...collections.tagsCollection.values()].map(({ name }) => name).sort();
  const sentNames = () =>
    mocks.request.mock.calls.map(([, first, body]) => {
      const { name } = z
        .looseObject({ name: z.string().optional() })
        .parse(typeof first === 'string' ? body : first);
      return name;
    });
  const answered = async (code: number, isOwn: boolean) => {
    const { ApiError } = await import('./api');
    return new ApiError(code, 'No', false, undefined, isOwn);
  };
  /** The next request, which is answered when the test says so. */
  function answerLater() {
    let settle = { resolve: (_: object) => {}, reject: (_: Error) => {} };
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          settle = { resolve, reject };
        }),
    );
    return {
      resolve: (value: object) => settle.resolve(value),
      reject: (error: Error) => settle.reject(error),
    };
  }
  const blocked = () => status.getSyncStatus().blocked;
  const databases = async () => (await indexedDB.databases()).map(({ name }) => name);
  const connect = (isOnline: boolean) => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(isOnline);
    window.dispatchEvent(new Event(isOnline ? 'online' : 'offline'));
  };

  /** Two changes: the first gets through, and the server is away for the second. Returns their ids. */
  async function keepFirst() {
    mocks.request.mockReset().mockImplementation(lost).mockResolvedValueOnce(done);
    const ids = [(await create('Kitchen')).id, (await create('Garden', second)).id];
    await pass(100);
    expect(await stored()).toHaveLength(2);
    return ids as [string, string];
  }

  it('does not count what is done as unsent, here or for another tab', async () => {
    refuse('delete');
    const [, waiting] = await keepFirst();
    expect(pending()).toBe(1);
    expect(await unsent()).toEqual([waiting]);
    // The next page sends it again, so there it waits.
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await load();
    expect(await unsent()).toHaveLength(2);
    expect(pending()).toBe(2);
  });

  it('does not count what is done as unsent in a tab that opens beside it', async () => {
    refuse('delete');
    await keepFirst();
    // The tab with the outbox stays open, and keeps its locks.
    const theirs = held;
    isTaken = true;
    mocks.close = () => {};
    vi.resetModules();
    held = theirs;
    status = await import('./syncStatus');
    collections = await import('./collections');
    expect(pending()).toBe(1);
  });

  it('counts what is done again once it takes the outbox over, and can discard it if it is refused', async () => {
    mocks.request.mockReset().mockImplementation(lost);
    const { id: kitchen } = await create('Kitchen');
    await create('Garden', second);
    await pass(100);
    isTaken = true;
    await load();
    expect(pending()).toBe(2);
    // The tab with the outbox gets the first through, but cannot take it out.
    const lock = `${OUTBOX}:finished:${kitchen}`;
    held.add(lock);
    await pass(5000);
    expect(status.getPendingWriteIds()).toHaveLength(1);
    // It closes, and a third tab gets the outbox.
    held.delete(lock);
    await pass(5000);
    expect(pending()).toBe(2);
    held.add(lock);
    await pass(5000);
    expect(pending()).toBe(1);
    // That closes too, and something refuses the change now.
    held.delete(lock);
    isTaken = false;
    mocks.request.mockReset().mockRejectedValue(await answered(403, false));
    inLine.shift()?.({});
    await pass(RELOAD_MS + 1000);
    expect(blocked()?.id).toBe(kitchen);
    expect(pending()).toBe(2);
    mocks.request.mockReset().mockResolvedValue(done);
    expect(await collections.discardBlockedWrite(kitchen)).toBe('discarded');
    await pass(100);
    expect(sentNames()).toEqual(['Garden']);
    expect(await stored()).toEqual([]);
  });

  it('sends a few times a minute at most for as long as it is full, and warns once', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.request.mockReset().mockImplementation(lost);
    await create('Kitchen');
    await create('Garden', second);
    refuse('put', 'delete');
    vi.mocked(console.warn).mockClear();
    mocks.request.mockClear();
    await pass(600_000);
    expect(sent().length).toBeGreaterThan(5);
    expect(sent().length).toBeLessThanOrEqual(14);
    const warnings = vi.mocked(console.warn).mock.calls.map(([problem]) => String(problem));
    expect(warnings.filter((problem) => problem.startsWith('The device'))).toHaveLength(1);
  });

  it('sends each change once, however long what is done stays there', async () => {
    refuse('delete');
    mocks.request.mockReset().mockResolvedValue(done);
    await create('Kitchen');
    await create('Garden', second);
    await create('Attic', third);
    await pass(300_000);
    expect(sentNames()).toEqual(['Kitchen', 'Garden', 'Attic']);
    expect(await stored()).toHaveLength(3);
  });

  it('sends a file to a task or comment whose change is done but still there', async () => {
    refuse('delete');
    const comment = uuid('c');
    await write(() =>
      collections.commentsCollection.insert({
        id: comment,
        workspaceId: uuid('b'),
        projectId: project,
        taskId: uuid('d'),
        userId: USER,
        body: [{ type: 'paragraph', content: [{ type: 'text', text: 'Milk', styles: {} }] }],
        createdAt: '2026-12-01T08:00:00.000Z',
        editedAt: null,
      } as never),
    );
    await pass(100);
    expect(sent()).toEqual(['createComment']);
    expect(await stored()).toHaveLength(1);
    expect(await collections.placeOfParent(uuid('d'), comment)).toBe('unknown');
  });

  it.each(['true', 'counting 1'])(
    'leaves its storage alone while the account is leaving or counted (%s), and goes on if it stays',
    async (mark) => {
      const empty = refuse('delete');
      await keepFirst();
      connect(false);
      setMark(mark);
      empty();
      const removing = vi.spyOn(IDBObjectStore.prototype, 'delete');
      await pass(300_000);
      expect(removing).not.toHaveBeenCalled();
      setMark(null);
      await pass(60_000);
      expect(await stored()).toHaveLength(1);
      mocks.request.mockReset().mockResolvedValue(done);
      connect(true);
      await pass(100);
      expect(sentNames()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    },
  );

  it.each(['true', 'counting 1'])(
    'shows what the server has in a tab that opens while another signs the account out (%s)',
    async (mark) => {
      mocks.request.mockReset().mockResolvedValue({ txid: null, appliedTxid: 7 });
      await create('Kitchen');
      await pass(100);
      expect(await taken()).toHaveLength(1);
      setMark(mark);
      // It does not get the outbox.
      isTaken = true;
      await load();
      expect(collections.tagsCollection.get(id)?.name).toBe('Kitchen');
      // The sign-out is cut short.
      setMark(null);
      await pass(1000);
      expect(collections.tagsCollection.get(id)?.name).toBe('Kitchen');
    },
  );

  it('never brings back what a sign-out has deleted', async () => {
    const empty = refuse('put', 'delete');
    empty();
    const again = refuse('delete');
    await keepFirst();
    setMark('true');
    (await import('./localStore')).deleteOutbox(USER);
    await pass(1000);
    again();
    await pass(300_000);
    expect(await databases()).not.toContain(OUTBOX);
    // Nor once the account signs in again.
    setMark(null);
    await pass(300_000);
    expect(await databases()).not.toContain(OUTBOX);
  });

  it('removes all of it when the account signs out here', async () => {
    refuse('delete');
    await keepFirst();
    setMark('true');
    await collections.clearLocalData(async () => true);
    await pass(300_000);
    expect(await databases()).not.toContain(OUTBOX);
  });

  /** One write of two tags, of which the server takes the first. */
  const createTwo = () =>
    write(() => {
      collections.tagsCollection.insert(tag('Garden', second));
      collections.tagsCollection.insert(tag('Attic', third));
    });

  it('keeps a write whole that the server has a part of, behind one that is still stored', async () => {
    const empty = refuse('delete');
    mocks.request
      .mockReset()
      .mockImplementation(lost)
      .mockResolvedValueOnce(done)
      .mockResolvedValueOnce({ txid: null, appliedTxid: 8 });
    await create('Kitchen');
    await createTwo();
    await pass(5000);
    expect(sentNames().slice(0, 3)).toEqual(['Kitchen', 'Garden', 'Attic']);
    expect(names()).toEqual(expect.arrayContaining(['Attic', 'Garden']));
    empty();
    mocks.request.mockReset().mockResolvedValue(done);
    await load();
    await pass(1000);
    expect(sentNames()).toEqual(['Kitchen', 'Garden', 'Attic']);
    expect(await stored()).toEqual([]);
  });

  it.each([
    ['behind one that is still stored', true],
    ['by itself', false],
  ])('stores what is left of a half sent write once it can, %s', async (_, isBehind) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.request.mockReset().mockImplementation(lost);
    if (isBehind) mocks.request.mockResolvedValueOnce(done);
    const { resolve } = answerLater();
    let empty = isBehind ? refuse('delete') : () => {};
    if (isBehind) await create('Kitchen');
    await createTwo();
    await pass(100);
    expect(sentNames().at(-1)).toBe('Garden');
    if (!isBehind) empty = refuse('put', 'delete');
    resolve({ txid: null, appliedTxid: 7 });
    await pass(100);
    expect(sentNames().at(-1)).toBe('Attic');
    empty();
    // Without a connection there is no next try.
    connect(false);
    await pass(10_000);
    // The part that the server has is kept too, for a page that opens offline.
    expect((await taken()).map(({ value }) => value.includes('Garden'))).toEqual([true]);
    mocks.request.mockReset().mockResolvedValue(done);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    await load();
    await pass(1000);
    expect(sentNames()).toEqual(['Attic']);
    expect(await stored()).toEqual([]);
  });

  it('shows no refused value in a later change once it can store that', async () => {
    sync('Old');
    const no = await answered(400, true);
    mocks.request.mockReset().mockImplementation(lost).mockResolvedValueOnce(done);
    const { reject } = answerLater();
    const empty = refuse('delete');
    await create('Garden', second);
    await rename('Refused');
    await change({ icon: 'tag' });
    await pass(100);
    expect(await stored()).toHaveLength(3);
    reject(no);
    await pass(100);
    connect(false);
    empty();
    await pass(10_000);
    expect(await stored()).toHaveLength(1);
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await load();
    sync('Old');
    expect(collections.tagsCollection.get(id)).toMatchObject({ name: 'Old', icon: 'tag' });
  });

  it('stores a correction that is made while an earlier one is being stored', async () => {
    sync('Old');
    const [first, next] = [await answered(400, true), await answered(400, true)];
    mocks.request.mockReset().mockImplementation(lost);
    const answers = [answerLater(), answerLater()] as const;
    await rename('Refused');
    await change({ icon: 'leaf' });
    await change({ color: 'red' } as never);
    await pass(100);
    const empty = refuse('put');
    answers[0].reject(first);
    await pass(100);
    // The correction of the last change is on its way as the next one is made to it.
    empty();
    const { put } = IDBObjectStore.prototype;
    let isAnswered = false;
    vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (!isAnswered) answers[1].reject(next);
      isAnswered = true;
      return put.call(this, value, key);
    });
    connect(true);
    await pass(5000);
    connect(false);
    await pass(10_000);
    expect(isAnswered).toBe(true);
    mocks.request.mockReset().mockReturnValue(new Promise(() => {}));
    await load();
    sync('Old');
    expect(collections.tagsCollection.get(id)).toMatchObject({
      name: 'Old',
      icon: null,
      color: 'red',
    });
  });

  it('keeps a newer change stored behind one whose store could not be opened to remove it', async () => {
    const { IDBDatabase } = await import('fake-indexeddb');
    const { transaction } = IDBDatabase.prototype;
    sync('Old');
    mocks.request.mockReset().mockResolvedValue(done);
    await pass(100);
    const { resolve } = answerLater();
    await rename('First');
    await rename('Second');
    const failing = vi.spyOn(IDBDatabase.prototype, 'transaction').mockImplementation(function (
      this: IDBDatabase,
      ...args
    ) {
      if (args[1] === 'readwrite')
        throw new DOMException('The database connection is closing', 'InvalidStateError');
      return transaction.apply(this, args);
    });
    resolve(done);
    await pass(100);
    expect(sentNames()).toEqual(['First', 'Second']);
    expect(await stored()).toHaveLength(2);
    failing.mockRestore();
    await pass(10_000);
    expect(await stored()).toEqual([]);
  });

  it('keeps what the server has as taken once it can, for a page that opens offline', async () => {
    const { resolve } = answerLater();
    const { id: key } = await create('Kitchen');
    const empty = refuse('put', 'delete');
    resolve({ txid: null, appliedTxid: 7 });
    await pass(100);
    expect(await stored()).toHaveLength(1);
    expect(await taken()).toEqual([]);
    empty();
    await pass(10_000);
    expect(await stored()).toEqual([]);
    expect((await taken()).map((each) => each.id)).toEqual([key]);
  });

  it('takes a change out that is done though it has no room to keep it as taken', async () => {
    const { resolve } = answerLater();
    await create('Kitchen');
    refuse('put');
    resolve({ txid: null, appliedTxid: 7 });
    await pass(100);
    expect(await stored()).toEqual([]);
    expect(await taken()).toEqual([]);
  });

  describe('and streams what the server has meanwhile', () => {
    /** Brings what a transaction did to the tags, once the page asks for more. */
    let stream: (txid: number, ...rows: ReturnType<typeof tag>[]) => Promise<void>;

    beforeEach(async () => {
      let answer: ((response: Response) => void) | undefined;
      mocks.tags = () =>
        new Promise((resolve) => {
          answer = resolve;
        });
      stream = async (txid, ...rows) => {
        await vi.waitFor(() => expect(answer).toBeDefined());
        const messages = rows.map((row) => ({
          key: row.id,
          value: {
            id: row.id,
            workspace_id: row.workspaceId,
            project_id: row.projectId,
            name: row.name,
            parent_id: null,
            icon: null,
            color: null,
            position: null,
          },
          headers: { operation: 'insert', txids: [txid] },
        }));
        const respond = answer;
        answer = undefined;
        respond?.(
          new Response(JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]), {
            headers: {
              'content-type': 'application/json',
              'electric-handle': 'log',
              'electric-offset': `${txid}_0`,
              'electric-cursor': String(txid),
              'electric-up-to-date': '',
              'electric-schema': '{}',
            },
          }),
        );
        await pass(100);
      };
      await load();
      await stream(5);
    });
    afterEach(() => {
      mocks.tags = null;
    });

    /**
     * The server takes a change, or the first part of one, as 7, and the device can store nothing by
     * then. The rest gets through as 8, once there is a connection.
     */
    async function takeWhileFull(change: () => Promise<unknown>) {
      let empty = () => {};
      mocks.request
        .mockReset()
        .mockResolvedValue({ txid: 8 })
        .mockImplementationOnce(async () => {
          empty = refuse('put', 'delete');
          return { txid: 7 };
        })
        .mockImplementationOnce(lost);
      await change();
      await pass(100);
      expect(await stored()).toHaveLength(1);
      expect(await taken()).toEqual([]);
      connect(false);
      return () => empty();
    }

    describe.each([
      ['a change', () => create('Garden', second), false],
      ['the part it has of a change', () => createTwo(), true],
    ])('of %s', (_, change, isPart) => {
      /** The rows of a part wait for the rest of the change. */
      async function streamAll() {
        connect(true);
        await pass(100);
        await stream(7, tag('Garden', second));
        if (isPart) await stream(8, tag('Attic', third));
      }

      it('keeps nothing that has its rows saved before there is room', async () => {
        const empty = await takeWhileFull(change);
        await streamAll();
        empty();
        await pass(60_000);
        expect(await stored()).toEqual([]);
        expect(await taken()).toEqual([]);
      });

      it('keeps it as far along as the log is by then', async () => {
        const empty = await takeWhileFull(change);
        await stream(6, tag('Theirs'));
        empty();
        await pass(10_000);
        expect(await stored()).toHaveLength(isPart ? 1 : 0);
        const [kept, ...others] = await taken();
        expect(others).toEqual([]);
        expect(kept?.value).toContain('"6_0"');
        await streamAll();
        expect(await stored()).toEqual([]);
        expect(await taken()).toEqual([]);
      });
    });

    it.each([
      ['moves on', 6, () => tag('Theirs')],
      ['brings its rows', 7, () => tag('Garden', second)],
    ])('has it right on the device if the log %s just as it is stored', async (_, txid, row) => {
      const empty = await takeWhileFull(() => create('Garden', second));
      empty();
      const { put } = IDBObjectStore.prototype;
      const heard = vi.fn();
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        const { transaction } = this;
        const { oncomplete } = transaction;
        // A busy page hears late that it is stored.
        if (String(key).startsWith('taken:') && heard.mock.calls.length === 0) {
          heard();
          transaction.oncomplete = (event) =>
            void stream(txid, row()).then(() => oncomplete?.call(transaction, event));
        }
        return put.call(this, value, key);
      });
      await pass(10_000);
      expect(heard).toHaveBeenCalledOnce();
      expect(await stored()).toEqual([]);
      const places = (await taken()).map(({ value }) => /"\d+_0"/.exec(value)?.[0]);
      expect(places).toEqual(txid === 7 ? [] : ['"6_0"']);
    });
  });

  describe('and has a blocked change to discard', () => {
    /** The first of two changes is refused on its way. */
    async function block() {
      mocks.request.mockReset().mockRejectedValue(await answered(403, false));
      const { id: kitchen } = await create('Kitchen');
      await create('Garden', second);
      await pass(100);
      expect(blocked()?.id).toBe(kitchen);
      return kitchen;
    }

    it('keeps it blocked if it can do nothing, and discards it once it can', async () => {
      const kitchen = await block();
      const empty = refuse('put', 'delete');
      await expect(collections.discardBlockedWrite(kitchen)).rejects.toThrow('Full');
      expect(blocked()?.id).toBe(kitchen);
      expect(names()).toEqual(['Garden', 'Kitchen']);
      expect(pending()).toBe(2);
      empty();
      // Nothing takes it out later either: its user was told that it stays.
      await pass(120_000);
      expect(new Set(sentNames())).toEqual(new Set(['Kitchen']));
      expect(await stored()).toHaveLength(2);

      expect(await collections.discardBlockedWrite(kitchen)).toBe('discarded');
      expect(names()).toEqual(['Garden']);
      expect(await stored()).not.toContain(`tx:${kitchen}`);
      mocks.request.mockReset().mockResolvedValue(done);
      await load();
      await pass(100);
      expect(sentNames()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    });

    it('sends it after all, if it can, once it could not be discarded', async () => {
      const kitchen = await block();
      const empty = refuse('put', 'delete');
      await collections.discardBlockedWrite(kitchen).catch(() => {});
      empty();
      mocks.request.mockReset().mockResolvedValue(done);
      connect(true);
      await pass(100);
      expect(sentNames()).toEqual(['Kitchen', 'Garden']);
      expect(await stored()).toEqual([]);
    });

    /**
     * Asks for the discard as the next try is under way, on a device that is not done with it until
     * `goOn`: the changes are being counted meanwhile.
     */
    async function discardDuringTry(...refused: ('put' | 'delete')[]) {
      const kitchen = await block();
      const answer = answerLater();
      connect(true);
      await pass(10);
      expect(sentNames()).toEqual(['Kitchen', 'Kitchen']);
      const empty = refuse(...refused);
      setMark('counting 1');
      const outcome = collections
        .discardBlockedWrite(kitchen)
        .catch((error: Error) => error.message);
      await pass(10);
      const goOn = async () => {
        await pass(10);
        setMark(null);
        await pass(100);
      };
      return { kitchen, answer, empty, outcome, goOn };
    }

    it('says nothing of a refusal by the server while it is being discarded', async () => {
      const { kitchen, answer, outcome, goOn } = await discardDuringTry('put');
      answer.reject(await answered(400, true));
      await goOn();
      expect(await outcome).toBe('discarded');
      expect(mocks.toast).not.toHaveBeenCalled();
      expect(names()).toEqual(['Garden']);
      expect(await stored()).not.toContain(`tx:${kitchen}`);
    });

    it('says that it was saved if it got through first, though the device can do nothing', async () => {
      const { answer, empty, outcome, goOn } = await discardDuringTry('put', 'delete');
      mocks.request.mockReset().mockResolvedValue(done);
      answer.resolve(done);
      await goOn();
      expect(await outcome).toBe('saved');
      empty();
      await pass(10_000);
      expect(sentNames()).toEqual(['Garden']);
      expect(await stored()).toEqual([]);
    });

    it('keeps it as taken if it got through after it was taken out', async () => {
      const { kitchen, answer, empty, outcome, goOn } = await discardDuringTry('put');
      await goOn();
      expect(await stored()).not.toContain(`tx:${kitchen}`);
      answer.resolve({ txid: null, appliedTxid: 7 });
      await pass(100);
      expect(await outcome).toBe('saved');
      empty();
      await pass(10_000);
      expect((await taken()).map((each) => each.id)).toEqual([kitchen]);
    });

    it('sends it after all if a try begins while it turns out that it cannot be discarded', async () => {
      const kitchen = await block();
      refuse('put', 'delete');
      mocks.request.mockReset().mockResolvedValue(done);
      const outcome = collections
        .discardBlockedWrite(kitchen)
        .catch((error: Error) => error.message);
      connect(true);
      await pass(1000);
      expect(['Full', 'saved']).toContain(await outcome);
      expect(sentNames()).toEqual(['Kitchen', 'Garden']);
      expect(blocked()).toBeNull();
      expect(pending()).toBe(0);
    });

    it('discards it while an older one that is done is still there', async () => {
      const refusal = await answered(403, false);
      const empty = refuse('delete');
      mocks.request.mockReset().mockRejectedValue(refusal).mockResolvedValueOnce(done);
      await create('Attic', third);
      const { id: kitchen } = await create('Kitchen');
      await rename('Pantry');
      await create('Garden', second);
      await pass(100);
      expect(blocked()?.id).toBe(kitchen);
      mocks.request.mockReset().mockResolvedValue(done);
      expect(await collections.discardBlockedWrite(kitchen)).toBe('discarded');
      await pass(100);
      expect(names()).not.toContain('Pantry');
      expect(sentNames()).toEqual(['Garden']);
      expect(blocked()).toBeNull();
      expect(pending()).toBe(0);
      expect(await unsent()).toEqual([]);
      expect(await stored()).toHaveLength(4);

      // The next page sends the others again, and never what was discarded.
      empty();
      mocks.request.mockClear();
      await load();
      await pass(1000);
      expect(sentNames()).toEqual(['Attic', 'Garden']);
      expect(await stored()).toEqual([]);
      expect(mocks.toast).not.toHaveBeenCalled();
    });

    it('discards it for good though it has no room to note that', async () => {
      const kitchen = await block();
      const { put } = IDBObjectStore.prototype;
      const removed = new WeakSet<object>();
      const { delete: take } = IDBObjectStore.prototype;
      vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (
        this: IDBObjectStore,
        key,
      ) {
        removed.add(this.transaction);
        return take.call(this, key);
      });
      // There is room only for as much as leaves.
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
        this: IDBObjectStore,
        value: unknown,
        key?: IDBValidKey,
      ) {
        if (removed.has(this.transaction)) return put.call(this, value, key);
        this.transaction.abort();
        throw new DOMException('Full', 'QuotaExceededError');
      });
      expect(await collections.discardBlockedWrite(kitchen)).toBe('discarded');
      expect(names()).toEqual(['Garden']);
      expect(await stored()).toHaveLength(1);
    });
  });
});

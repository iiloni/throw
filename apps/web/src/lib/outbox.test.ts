import { STATUS_CATEGORIES } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELOAD_MS } from './outboxLeader';

const mocks = vi.hoisted(() => ({
  // Outlives a page load, as IndexedDB does.
  stored: new Map<string, string>(),
  reading: Promise.resolve(),
  /** The look of a tab without the outbox at what is left in it. */
  looking: Promise.resolve(),
  /** The storing of one write, and of several at once. */
  setting: Promise.resolve(),
  replacing: Promise.resolve(),
  /** Whether another tab keeps the outbox, and how it lets go of it. */
  follows: false,
  release: () => {},
  /** Tells the open page that another tab has deleted the outbox, as it signed the account out. */
  deleted: () => {},
  /** Whether the account has signed out, while the page is still open. */
  gone: false,
  /** Whether the open page says that it may still save changes. */
  saving: false,
  toast: vi.fn(),
  send: vi.fn(),
  /** Changes to rows other than new workspaces: the request's name, the row's id and the body. */
  request: vi.fn(),
  /** What the device's database holds of each collection, or null for a page that has none. */
  device: null as Map<string, { offset: string; rows: Record<string, unknown>[] }> | null,
  /** The reading of a collection's rows from it. */
  opening: async (_id: string) => {},
  /** Settles once the database has answered nothing for too long. */
  silence: new Promise<void>(() => {}),
  /** The open page's own: the mocked module outlives a page load, and so would what it imports. */
  createOnlineDetector: null as typeof import('./localStore').createOnlineDetector | null,
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: 'user-1' }),
  resolveSignedInUser: async () => ({ id: 'user-1', name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `throw-account-removed:${userId}`,
  pageAccountGone: () => mocks.gone,
}));
vi.mock('./shapeFetch', () => {
  const pending = () => new Promise<Response>(() => {});
  return {
    shapeFetch: pending,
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
  createOnlineDetector: () => mocks.createOnlineDetector?.(),
  deleteOutbox: () => mocks.stored.clear(),
  openLocalDatabase: async () => {
    const { device } = mocks;
    if (!device) return null;
    const position = (id: string) => ({ handle: 'log', offset: device.get(id)?.offset ?? '0_0' });
    return {
      persistence: {
        adapter: {
          loadSubset: async (id: string) => {
            await mocks.opening(id);
            return (device.get(id)?.rows ?? []).map((value) => ({
              key: value.id ?? value.taskId,
              value,
            }));
          },
          loadCollectionMetadata: async (id: string) => [
            { key: 'electric:resume', value: { kind: 'resume', ...position(id) } },
          ],
          applyCommittedTx: async () => {},
          ensureIndex: async () => {},
        },
      },
      rows: { savedPosition: async (id: string) => position(id), isBehind: () => false },
      whileAnswering: (work: Promise<void>) => Promise.race([work, mocks.silence]),
      destroy: async () => {},
    };
  },
  queuedWriteIds: async () => {
    await mocks.looking;
    return [...mocks.stored.keys()]
      .filter((key) => key.startsWith('tx:'))
      .map((key) => key.slice('tx:'.length));
  },
  createOutboxStorage: (_: string, isSigningOut: () => boolean, onDeleted: () => void) => {
    mocks.deleted = onDeleted;
    return {
      get: async (key: string) => mocks.stored.get(key) ?? null,
      set: async (key: string, value: string) => {
        await mocks.setting;
        mocks.stored.set(key, value);
      },
      delete: async (key: string) => void mocks.stored.delete(key),
      keys: async () => {
        await mocks.reading;
        return [...mocks.stored.keys()];
      },
      clear: async () => mocks.stored.clear(),
      replace: async (entries: ReadonlyMap<string, string>, ...keys: string[]) => {
        if (isSigningOut()) throw new Error('This account is signing out.');
        // Storing fails on a full device, and removing does not.
        if (entries.size > 0) await Promise.all([mocks.setting, mocks.replacing]);
        for (const [entry, value] of entries) mocks.stored.set(entry, value);
        for (const key of keys) mocks.stored.delete(key);
      },
      taken: {
        get: async (id: string) => mocks.stored.get(`taken:${id}`) ?? null,
        all: async () =>
          [...mocks.stored]
            .filter(([key]) => key.startsWith('taken:'))
            .map(([key, value]) => ({ id: key.slice('taken:'.length), value })),
        revise: async (id: string, revise: (value: string) => string | null) => {
          const key = `taken:${id}`;
          const value = mocks.stored.get(key);
          const next = value === undefined ? null : revise(value);
          if (next === null) mocks.stored.delete(key);
          else mocks.stored.set(key, next);
        },
        forget: async (id: string, value?: string) => {
          const key = `taken:${id}`;
          if (value === undefined || mocks.stored.get(key) === value) mocks.stored.delete(key);
        },
      },
    };
  },
}));
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: {
    createWorkspace: ({ name }: { name: string }) => mocks.send(name),
    ...Object.fromEntries(
      [
        'updateProject',
        'updateStatus',
        'updateTask',
        'saveReminder',
        'deleteReminder',
        'deleteComment',
        'deleteTag',
        'updateWorkspace',
      ].map((name) => [name, (id: string, body?: unknown) => mocks.request(name, id, body)]),
    ),
    ...Object.fromEntries(
      ['createProject', 'createTask', 'createTag', 'createStatus', 'addCommentReaction'].map(
        (name) => [name, (body: { id: string }) => mocks.request(name, body.id, body)],
      ),
    ),
    updateComment: (id: string, body: unknown) => mocks.request('updateComment', id, body),
    createComment: (body: { id: string }) => mocks.request('createComment', body.id, body),
  },
}));

const SAVING_LOCK = 'throw-account-removed:user-1:saving';
/**
 * The lock of the tab that keeps the outbox: granted at once, unless another tab has it. And the one
 * by which a page says that it may save changes.
 */
Object.defineProperty(navigator, 'locks', {
  configurable: true,
  value: {
    request: async (
      name: string,
      options: LockOptions,
      callback: (lock: object | null) => unknown,
    ) => {
      if (name === SAVING_LOCK) {
        const held = callback({});
        mocks.saving = true;
        return Promise.resolve(held).finally(() => {
          mocks.saving = false;
        });
      }
      if (!mocks.follows) return callback({});
      if (options.ifAvailable) return callback(null);
      await new Promise<void>((resolve) => {
        mocks.release = resolve;
      });
      return callback({});
    },
    query: async () => ({ held: mocks.follows ? [{ name: 'throw-outbox-user-1' }] : [] }),
  },
});

/** An answer to a write: a refusal of Throw's server, or of something in front of it. */
async function answer(code: number, { refused }: { refused: boolean }) {
  const { ApiError } = await import('./api');
  return new ApiError(code, 'Refused', false, undefined, refused);
}

let collections: typeof import('./collections');
let status: typeof import('./syncStatus');
let compatibility: typeof import('./compatibility');

/** What the page listens to, which would otherwise outlive it here. */
let listening = new AbortController();
for (const target of [window, document]) {
  const addEventListener = target.addEventListener.bind(target);
  target.addEventListener = (type: string, listener: EventListenerOrEventListenerObject) =>
    addEventListener(type, listener, { signal: listening.signal });
}

/** Loads the page: what the outbox stored is all that is left of the last one. */
async function load() {
  // The last page's retries and listeners end with it.
  const now = Date.now();
  vi.clearAllTimers();
  // Clearing them also sets the clock back, and writes are sent by when they were made.
  vi.setSystemTime(now);
  listening.abort();
  listening = new AbortController();
  vi.resetModules();
  status = await import('./syncStatus');
  compatibility = await import('./compatibility');
  const store = await vi.importActual<typeof import('./localStore')>('./localStore');
  mocks.createOnlineDetector = store.createOnlineDetector;
  collections = await import('./collections');
}

function create(last: string, name: string) {
  const id = `019bd4c0-0000-7000-8000-00000000000${last}`;
  const transaction = collections.write(() =>
    collections.workspacesCollection.insert({ id, name, position: `a${last}` }),
  );
  // Its failure is the outbox's to handle.
  transaction.isPersisted.promise.catch(() => {});
  return transaction;
}
/** Has the device fail to store the next write, and only that. */
function failToStoreOnce() {
  const failed = vi.fn();
  mocks.setting = {
    // biome-ignore lint/suspicious/noThenProperty: fails as it is waited for, not before.
    then: (_: unknown, reject: (error: Error) => void) => {
      mocks.setting = Promise.resolve();
      failed();
      reject(new DOMException('Full', 'QuotaExceededError'));
    },
  } as unknown as Promise<void>;
  return failed;
}
const SIGN_OUT_MARK = 'throw-account-removed:user-1';
/** Another tab marks the account, or takes the mark away. */
function setMark(mark: string | null) {
  if (mark === null) localStorage.removeItem(SIGN_OUT_MARK);
  else localStorage.setItem(SIGN_OUT_MARK, mark);
  window.dispatchEvent(
    new StorageEvent('storage', { key: SIGN_OUT_MARK, storageArea: localStorage }),
  );
}
const signOut = () => setMark('true');
/** The sign-out failed or was called off, or the account signed in again. */
const stay = () => setMark(null);
const sent = () => mocks.send.mock.calls.map(([name]) => name);
const names = () => [...collections.workspacesCollection.values()].map(({ name }) => name);

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  mocks.stored.clear();
  mocks.reading = Promise.resolve();
  mocks.looking = Promise.resolve();
  mocks.setting = Promise.resolve();
  mocks.replacing = Promise.resolve();
  mocks.follows = false;
  mocks.gone = false;
  mocks.device = null;
  mocks.opening = async () => {};
  mocks.silence = new Promise(() => {});
  mocks.toast.mockReset();
  mocks.send.mockReset().mockResolvedValue({ txid: null });
  mocks.request.mockReset().mockResolvedValue({ txid: null, refused: [] });
  await load();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('is done with a write once the server has it, not once it streams back', async () => {
  mocks.send.mockResolvedValue({ txid: 7 });
  create('1', 'Kitchen');
  await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0));
  await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  // Still shown until the stream takes over.
  expect(names()).toEqual(['Kitchen']);
  // A page that closes meanwhile must not send it again, over somebody's newer edit.
  await load();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(sent()).toEqual(['Kitchen']);
});

it('is not offline once the server has refused a change', async () => {
  mocks.send.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  mocks.send.mockRejectedValue(await answer(404, { refused: true }));
  create('1', 'Kitchen');
  await vi.waitFor(() => expect(status.getSyncStatus().offline).toBe(true));
  // The retry has an answer, though not the one hoped for.
  await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0), { timeout: 5000 });
  expect(status.getSyncStatus().offline).toBe(false);
});

describe('a change that something in front of the server refuses', () => {
  const label = 'Workspace “Kitchen”';
  /** What the server answers when it is asked whether it is there. */
  let check: () => Promise<Response>;

  beforeEach(() => {
    check = async () => new Response(JSON.stringify({ min: 1, max: 1 }));
    vi.stubGlobal('fetch', () => check());
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['nothing answers', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a page answers', async () => new Response('<p>Welcome to the hotel</p>')],
    ['a proxy answers', async () => new Response('', { status: 502 })],
  ])('is offline, and never blocked, while the server is not there (%s)', async (_, answers) => {
    check = answers;
    const seen: unknown[] = [];
    status.subscribeToSyncStatus(() => seen.push(status.getSyncStatus().blocked));
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    await vi.waitFor(() => expect(sent().length).toBeGreaterThan(1), { timeout: 5000 });
    expect(seen.filter(Boolean)).toEqual([]);
    expect(status.getSyncStatus().offline).toBe(true);
    // Its next refusal says so, once the server is there.
    check = async () => new Response(JSON.stringify({ min: 1, max: 1 }));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    expect(status.getSyncStatus().offline).toBe(false);
  });

  /** A project of that workspace, made after it. */
  function createProjectIn(last: string, project: string) {
    const [workspaceId, id] = [last, project].map(
      (end) => `019bd4c0-0000-7000-8000-00000000000${end}`,
    ) as [string, string];
    const { write, projectsCollection, statusesCollection } = collections;
    write(() => {
      projectsCollection.insert({
        id,
        workspaceId,
        name: 'Menu',
        key: 'MEN',
        icon: null,
        color: 'red',
        priorityNames: ['', '', '', '', ''],
        position: 'a0',
        deletedAt: null,
      } as never);
      for (const [index, category] of STATUS_CATEGORIES.entries())
        statusesCollection.insert({
          id: `019bd4c0-0000-7000-8000-0000000000f${index}`,
          workspaceId,
          projectId: id,
          name: category,
          category,
          icon: null,
          color: null,
          isDefault: true,
          position: `a${index}`,
        } as never);
    }).isPersisted.promise.catch(() => {});
  }

  it('takes along the changes that need it when it is discarded, without a word of each', async () => {
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    createProjectIn('1', '5');
    collections
      .write(() =>
        collections.workspacesCollection.update('019bd4c0-0000-7000-8000-000000000001', (draft) => {
          draft.name = 'Bakery';
        }),
      )
      .isPersisted.promise.catch(() => {});
    create('2', 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    // As the server answers a change to something it does not have.
    mocks.request.mockRejectedValue(await answer(404, { refused: true }));
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    await collections.discardBlockedWrite(id);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(sent()).toEqual(['Garden']);
    expect(names()).not.toContain('Bakery');
    expect([...collections.projectsCollection.values()]).toEqual([]);
    expect(status.getSyncStatus().pending).toBe(0);
  });

  it('is discarded also when its last try failed in another way', async () => {
    mocks.send.mockRejectedValueOnce(await answer(403, { refused: false }));
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    const { id } = create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toBeNull(), { timeout: 5000 });
    await collections.discardBlockedWrite(id);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(names()).toEqual([]);
  });

  it('is discarded also when the page closes right after that', async () => {
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    // Its next try is on its way for a long time.
    mocks.send.mockReset().mockReturnValue(new Promise(() => {}));
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    void collections.discardBlockedWrite(id);
    await vi.advanceTimersByTimeAsync(50);
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    await load();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(sent()).toEqual(['Garden']);
    expect(names()).not.toContain('Kitchen');
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each([400, 403, 404, 413, 422])('is kept, and sent before the next (%i)', async (code) => {
    mocks.send.mockRejectedValue(await answer(code, { refused: false }));
    const { id } = create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(names()).toEqual(['Kitchen', 'Garden']);
    expect(new Set(sent())).toEqual(new Set(['Kitchen']));
    expect(mocks.stored.size).toBe(2);

    await load();
    expect(names()).toEqual(['Kitchen', 'Garden']);
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, blocked: null, offline: false });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each([{ status: 'ok' }, null, []])(
    'is kept when that says it went well, in words of its own (%j)',
    async (foreign) => {
      mocks.send.mockResolvedValueOnce(foreign);
      create('1', 'Kitchen');
      await vi.waitFor(() => expect(status.getSyncStatus().blocked).toMatchObject({ label }));
      expect(mocks.stored.size).toBe(1);
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      expect(sent()).toEqual(['Kitchen', 'Kitchen']);
    },
  );

  it('is named by what was refused, not by the rows that go with it', async () => {
    const { tagsCollection, tasksCollection, commentsCollection, write } = collections;
    const [tag, task, other] = ['a', 'b', 'c'].map(
      (last) => `019bd4c0-0000-7000-8000-00000000000${last}`,
    ) as [string, string, string];
    const synced = (collection: object) =>
      (collection as { _state: { syncedData: Map<string, object> } })._state.syncedData;
    synced(tagsCollection).set(tag, { id: tag, name: 'Urgent', projectId: other, parentId: null });
    synced(tasksCollection).set(task, {
      id: task,
      workspaceId: other,
      projectId: other,
      number: 1,
      title: 'Bake',
      description: [],
      priority: 3,
      size: null,
      statusId: other,
      parentId: null,
      primaryTagId: tag,
      position: 'a0',
      createdAt: '2026-12-01T08:00:00.000Z',
      closedAt: null,
      deletedAt: null,
      descriptionVersion: null,
    });
    synced(commentsCollection).set(other, { id: other, taskId: task });
    mocks.request.mockRejectedValue(await answer(403, { refused: false }));
    write(() => {
      tasksCollection.update(task, (draft) => {
        draft.primaryTagId = null;
      });
      tagsCollection.delete(tag);
      commentsCollection.delete(other);
    }).isPersisted.promise.catch(() => {});
    await vi.waitFor(() =>
      expect(status.getSyncStatus().blocked?.label).toBe('Tag “Urgent” and 1 more'),
    );
  });

  it('is offline rather than blocked once the connection is gone', async () => {
    mocks.send.mockRejectedValueOnce(await answer(403, { refused: false }));
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).not.toBeNull());
    await vi.waitFor(
      () => expect(status.getSyncStatus()).toMatchObject({ blocked: null, offline: true }),
      { timeout: 5000 },
    );
  });

  it.each(['waiting', 'being sent'])(
    'can be discarded, which sends the next (while it is %s)',
    async (when) => {
      const refusal = await answer(403, { refused: false });
      mocks.send.mockRejectedValue(refusal);
      const { id } = create('1', 'Kitchen');
      create('2', 'Garden');
      await vi.waitFor(() => expect(status.getSyncStatus().blocked).not.toBeNull());
      let refuse = () => {};
      if (when === 'being sent') {
        mocks.send.mockReturnValueOnce(
          new Promise((_, reject) => {
            refuse = () => reject(refusal);
          }),
        );
        const tries = sent().length;
        window.dispatchEvent(new Event('online'));
        await vi.waitFor(() => expect(sent()).toHaveLength(tries + 1));
      }
      mocks.send.mockClear().mockImplementation(async () => ({ txid: null }));
      const discarding = collections.discardBlockedWrite(id);
      refuse();
      await discarding;
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      expect(sent()).toEqual(['Garden']);
      expect(names()).not.toContain('Kitchen');
      expect(status.getSyncStatus()).toMatchObject({ pending: 0, blocked: null });
      expect(mocks.toast).not.toHaveBeenCalled();
    },
  );

  it('is discarded also when the device cannot store that the try under way failed', async () => {
    let refuse = () => {};
    const refusal = await answer(403, { refused: false });
    mocks.send.mockRejectedValueOnce(refusal);
    const { id } = create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    mocks.send.mockReturnValueOnce(
      new Promise((_, reject) => {
        refuse = () => reject(refusal);
      }),
    );
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    const discarding = collections.discardBlockedWrite(id);
    const failed = failToStoreOnce();
    refuse();
    await discarding;
    expect(failed).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  });

  it('is not discarded once it got through', async () => {
    mocks.send.mockRejectedValueOnce(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).not.toBeNull());
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0));
    expect(await collections.discardBlockedWrite(id)).toBe('saved');
    expect(sent()).toEqual(['Kitchen', 'Kitchen']);
    expect(names()).toEqual([]);
  });

  it('says so when it gets through while it is being discarded, and keeps what needs it', async () => {
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    createProjectIn('1', '5');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    let accept = () => {};
    mocks.send.mockReset().mockReturnValue(
      new Promise((resolve) => {
        accept = () => resolve({ txid: null });
      }),
    );
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    const discarding = collections.discardBlockedWrite(id);
    await vi.advanceTimersByTimeAsync(50);
    accept();
    expect(await discarding).toBe('saved');
    expect(mocks.toast.mock.calls).toEqual([]);
    await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledOnce());
    expect(mocks.request.mock.calls[0]?.[0]).toBe('createProject');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('counts what would go with it, for the question', async () => {
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    const none = { changes: 0, trimmed: 0, files: 0, hasOthers: false };
    expect(collections.dependantsOf(id)).toEqual(none);
    createProjectIn('1', '5');
    expect(collections.dependantsOf(id)).toEqual({ ...none, changes: 1 });
    create('2', 'Garden');
    expect(collections.dependantsOf(id)).toEqual({ ...none, changes: 1, hasOthers: true });
    // Only looked at.
    expect(names()).toEqual(['Kitchen', 'Garden']);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(3));
  });

  it('is undone offline too, and stays so on a page that opens offline', async () => {
    mocks.send.mockRejectedValueOnce(await answer(403, { refused: false }));
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    const { id } = create('1', 'Kitchen');
    createProjectIn('1', '5');
    create('2', 'Garden');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    window.dispatchEvent(new Event('offline'));
    expect(await collections.discardBlockedWrite(id)).toBe('discarded');
    expect(names()).toEqual(['Garden']);
    expect(collections.projectsCollection.size).toBe(0);
    expect(mocks.stored.size).toBe(1);
    expect(status.getSyncStatus().pending).toBe(1);
    await load();
    expect(names()).toEqual(['Garden']);
  });

  it('waits with a discard while a sign-out counts the changes', async () => {
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    const { id } = create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).toEqual({ id, label }));
    setMark('counting 1');
    void collections.discardBlockedWrite(id);
    await vi.advanceTimersByTimeAsync(5000);
    expect(mocks.stored.size).toBe(1);
    expect(status.getSyncStatus().pending).toBe(1);
    stay();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(names()).toEqual([]);
  });
});

describe('taking the outbox over from a tab that closed', () => {
  /** Opens a second tab while the first has a write it could not send. */
  async function follow() {
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
    mocks.follows = true;
    await load();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    expect(status.getSyncStatus()).toMatchObject({ sharedTab: true, pending: 1 });
  }

  /** The other tab closes, and does not come back as one that reloads does. */
  async function handOver() {
    mocks.follows = false;
    mocks.release();
    await vi.advanceTimersByTimeAsync(RELOAD_MS);
  }

  it('sends what that tab left before anything new', async () => {
    await follow();
    let finish = () => {};
    mocks.reading = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await handOver();
    await vi.waitFor(() => expect(status.getSyncStatus().sharedTab).toBe(false));
    create('2', 'Garden');
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual([]);
    finish();
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus().pending).toBe(0);
  });

  it('stops counting what that tab had sent before it closed', async () => {
    await follow();
    // Only the takeover can tell.
    mocks.looking = new Promise(() => {});
    mocks.stored.clear();
    await handOver();
    await vi.waitFor(() =>
      expect(status.getSyncStatus()).toMatchObject({ sharedTab: false, pending: 0 }),
    );
    expect(sent()).toEqual([]);
  });

  it('stops counting what that tab has sent while it stays open, and only that', async () => {
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    mocks.follows = true;
    await load();
    expect(status.getSyncStatus()).toMatchObject({ sharedTab: true, pending: 2 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.getSyncStatus().pending).toBe(2);

    const [first] = mocks.stored.keys();
    mocks.stored.delete(first!);
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(1), { timeout: 3000 });
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.getSyncStatus().pending).toBe(1);

    mocks.stored.clear();
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0), { timeout: 3000 });
    expect(status.getSyncStatus().sharedTab).toBe(true);
  });

  it('counts what that tab queues while it sends the rest', async () => {
    await follow();
    const [[key, value]] = [...mocks.stored] as [[string, string]];
    mocks.stored.delete(key);
    mocks.stored.set('tx:later', value);
    await vi.advanceTimersByTimeAsync(3000);
    expect(status.getPendingWriteIds()).toEqual(['later']);
    // Signing out asks the outbox about them, and must not count them twice.
    expect(status.getOwnPendingWriteIds()).toEqual([]);
    mocks.stored.clear();
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0), { timeout: 3000 });
  });

  it('still counts what that tab has while the outbox cannot be read', async () => {
    await follow();
    mocks.looking = Promise.reject(new Error('Outbox unavailable'));
    mocks.looking.catch(() => {});
    mocks.stored.clear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.getSyncStatus().pending).toBe(1);
    mocks.looking = Promise.resolve();
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0), { timeout: 3000 });
  });

  /** The other tab closes. If it only reloaded, it would still have time to come back. */
  async function close() {
    mocks.follows = false;
    mocks.release();
    await vi.advanceTimersByTimeAsync(RELOAD_MS / 10);
    expect(status.getSyncStatus().sharedTab).toBe(true);
  }

  it('does so at once for a new write, which goes after what that tab left', async () => {
    await follow();
    await close();
    create('2', 'Garden');
    create('3', 'Attic');
    await vi.advanceTimersByTimeAsync(RELOAD_MS * 2);
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden', 'Attic']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus()).toMatchObject({ sharedTab: false, pending: 0 });
  });

  it('keeps a write made offline before the wait is over', async () => {
    await follow();
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    await close();
    create('2', 'Garden');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    expect(names()).toEqual(['Kitchen', 'Garden']);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('shows a new write over an older one of the same row', async () => {
    await follow();
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    await close();
    create('1', 'Larder');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    await vi.advanceTimersByTimeAsync(1000);
    expect(names()).toEqual(['Larder']);
  });

  it('sends a new write straight away when that tab was back first', async () => {
    await follow();
    await close();
    mocks.follows = true;
    await create('2', 'Garden').isPersisted.promise;
    expect(sent()).toEqual(['Garden']);
    expect(mocks.stored.size).toBe(1);
    expect(status.getSyncStatus()).toMatchObject({ sharedTab: true, pending: 1 });
  });

  it('undoes and reports a new write it cannot send when that tab was back first', async () => {
    await follow();
    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    await close();
    mocks.follows = true;
    await expect(create('2', 'Garden').isPersisted.promise).rejects.toThrow('Server unreachable');
    expect(names()).toEqual([]);
    expect(mocks.stored.size).toBe(1);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Throw is open in another tab, and only that tab can save changes offline.',
    });
  });

  it('undoes one that something in front of the server refuses, and says so', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ min: 1, max: 1 })));
    await follow();
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    await expect(create('2', 'Garden').isPersisted.promise).rejects.toThrow();
    expect(names()).toEqual([]);
    // Nothing waits for it: this tab does not try again.
    expect(status.getSyncStatus().blocked).toBeNull();
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Something between this device and your server refused it.',
    });
    vi.unstubAllGlobals();
  });

  it('says why one could not be saved that it sent before it took the outbox over', async () => {
    await follow();
    let lose = () => {};
    mocks.send.mockReturnValueOnce(
      new Promise((_, reject) => {
        lose = () => reject(new TypeError('Failed to fetch'));
      }),
    );
    const { promise } = create('2', 'Garden').isPersisted;
    promise.catch(() => {});
    await vi.waitFor(() => expect(sent()).toEqual(['Garden']));
    await handOver();
    await vi.waitFor(() => expect(status.getSyncStatus().sharedTab).toBe(false));
    lose();
    await expect(promise).rejects.toThrow('Server unreachable');
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'Throw is open in another tab, and only that tab can save changes offline.',
    });
  });

  it('sends nothing ahead of what it could not read', async () => {
    await follow();
    mocks.reading = Promise.reject(new DOMException('Unreadable', 'UnknownError'));
    mocks.reading.catch(() => {});
    await handOver();
    await vi.waitFor(() => expect(status.getSyncStatus().sharedTab).toBe(false));
    await expect(create('2', 'Garden').isPersisted.promise).rejects.toThrow('Unreadable');
    expect(names()).toEqual([]);
    expect(sent()).toEqual([]);
    expect(mocks.stored.size).toBe(1);
    expect(status.getSyncStatus().pending).toBe(1);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith('A change could not be saved', {
      description: 'It could not be stored on this device.',
    });

    // The next write reads it again, and still goes second.
    mocks.reading = Promise.resolve();
    create('3', 'Shed');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Shed']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus().pending).toBe(0);
  });
});

describe('a server that comes back while the device keeps its connection', () => {
  const lost = () => Promise.reject(new TypeError('Failed to fetch'));
  const check = () => compatibility.checkCompatibility(true).catch(() => {});
  /** Sends a change as the app does, after the check. */
  const request = () =>
    compatibility.compatibleFetch('https://throw.example/api/workspaces', { method: 'POST' });
  /** Has a table ask once, without the tries that follow. */
  const ask = (table: string) =>
    compatibility.compatibleShapeFetch(`https://throw.example/api/shapes/${table}`).catch(() => {});
  /** The tables that get no answer, and `compatibility` if the check does not either. */
  const failing = new Set<string>();

  beforeEach(() => {
    failing.clear();
    vi.stubGlobal('fetch', async (url: string) => {
      const name = url.split('/').at(-1) ?? '';
      if (failing.has(name)) return lost();
      return name === 'compatibility'
        ? new Response(JSON.stringify({ min: 1, max: 1 }))
        : new Response('[]', { headers: { 'electric-handle': 'log' } });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Two changes that wait for about a minute, since the first has failed so often. */
  async function waitLong() {
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    await vi.advanceTimersByTimeAsync(90_000);
    // Right after a try, so that the next is far off.
    const tries = sent().length;
    while (sent().length === tries) await vi.advanceTimersByTimeAsync(1000);
    mocks.send.mockClear();
  }

  it('gets the waiting changes at once, in order, and none before', async () => {
    failing.add('compatibility');
    await waitLong();
    for (let second = 0; second < 30; second += 1) {
      await check();
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(sent()).toEqual([]);

    mocks.send.mockReset().mockResolvedValue({ txid: null });
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false });
  });

  it('is not taken for a connection: the device is offline until a change gets through', async () => {
    failing.add('tags');
    await waitLong();
    await ask('tags');
    const { retryingShape } = await import('./shapeRetry');
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const waiting = vi.fn<typeof fetch>().mockImplementation(lost);
    const controller = new AbortController();
    const stopped = retryingShape(waiting)('https://throw.example/api/shapes/projects', {
      signal: controller.signal,
    }).catch(() => {});
    await vi.advanceTimersByTimeAsync(8000);
    waiting.mockClear();

    let answer = () => {};
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    mocks.send.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = () => resolve({ txid: null });
      }),
    );
    failing.clear();
    await ask('tags');
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen']);
    expect(status.getSyncStatus()).toMatchObject({ pending: 2, offline: true });
    // A table that gets through must not hurry one that keeps failing.
    expect(waiting).not.toHaveBeenCalled();
    answer();
    await vi.waitFor(() =>
      expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false }),
    );
    controller.abort();
    await stopped;
  });

  /**
   * Has a try sent on one return, and the server gone and back once more while that try has no
   * answer. Ends it with `lose`, or `answer` if it got through.
   */
  async function returnsDuringTry({
    headers = false,
  }: {
    /** Whether the answer has begun to arrive. */ headers?: boolean;
  } = {}) {
    failing.add('compatibility');
    await waitLong();
    await check();
    let lose = () => {};
    let answer = () => {};
    const end = new Promise<{ txid: null }>((resolve, reject) => {
      lose = () => reject(new TypeError('Failed to fetch'));
      answer = () => resolve({ txid: null });
    });
    const answering = fetch;
    vi.stubGlobal('fetch', (url: string) =>
      url.endsWith('/workspaces') && !headers ? end : answering(url),
    );
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    mocks.send.mockImplementationOnce(async () => {
      await request();
      return end;
    });
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen']);
    failing.add('compatibility');
    await check();
    // A return sooner than this after the last one waits.
    await vi.advanceTimersByTimeAsync(30_000);
    failing.clear();
    await check();
    return { lose, answer };
  }

  it.each([
    ['gets no answer', false],
    ['breaks off after the headers of its answer', true],
  ])('tries once more when it comes back during a try that %s', async (_, headers) => {
    const { lose } = await returnsDuringTry({ headers });
    lose();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
  });

  it('tries once more also when the device cannot store that the try failed', async () => {
    const { lose } = await returnsDuringTry();
    const failed = failToStoreOnce();
    lose();
    await vi.advanceTimersByTimeAsync(100);
    expect(failed).toHaveBeenCalledOnce();
    expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
  });

  it('gets the next change once when the try under way got through, also if that fails', async () => {
    const { answer } = await returnsDuringTry();
    mocks.send.mockImplementation(lost);
    answer();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('gets no second try of a change that left after a return which is told of later', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(100);
    failing.add('compatibility');
    await check();
    failing.clear();
    await check();
    // The outbox's own try, still on its way when the held back return is told of.
    let lose = () => {};
    mocks.send.mockReset().mockImplementation(lost);
    mocks.send.mockImplementationOnce(async () => {
      await request();
      return new Promise((_, reject) => {
        lose = () => reject(new TypeError('Failed to fetch'));
      });
    });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sent()).toEqual(['Kitchen']);
    lose();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets no second try of a change that has not left yet, after one that got through', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    mocks.send.mockReset().mockImplementation(lost);
    mocks.send.mockImplementationOnce(async () => {
      await request();
      return { txid: null };
    });
    let fail = () => {};
    mocks.send.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = () => reject(new TypeError('Failed to fetch'));
        }),
    );
    await check();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    failing.add('compatibility');
    await check();
    failing.clear();
    await check();
    fail();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('tries no more once the account is signing out by the time the try fails', async () => {
    const { lose } = await returnsDuringTry();
    localStorage.setItem('throw-account-removed:user-1', 'true');
    lose();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets no second try of a write whose first change was through before it was back', async () => {
    mocks.send.mockImplementation(lost);
    collections
      .write(() => {
        for (const [last, name] of [
          ['1', 'Kitchen'],
          ['2', 'Garden'],
        ])
          collections.workspacesCollection.insert({
            id: `019bd4c0-0000-7000-8000-00000000000${last}`,
            name: name!,
            position: `a${last}`,
          });
      })
      .isPersisted.promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(20_000);
    mocks.send
      .mockReset()
      .mockImplementation(request)
      .mockImplementationOnce(async () => {
        await request();
        // The server goes away, and is back by the check before the next change, which then fails.
        failing.add('compatibility');
        await check();
        failing.clear();
        failing.add('workspaces');
        return { txid: null };
      });
    while (sent().length === 0) await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it.each(['tags', 'compatibility'])(
    'gets the waiting changes at once although %s had failed and returned before them',
    async (name) => {
      const answered = () => (name === 'compatibility' ? check() : ask(name));
      failing.add(name);
      await answered();
      failing.delete(name);
      await answered();
      mocks.send.mockImplementation(lost);
      failing.add(name);
      create('1', 'Kitchen');
      // After tries at 0, 1, 3 and 7 seconds or a little later, the next is at 15.
      await vi.advanceTimersByTimeAsync(11_000);
      await answered();
      mocks.send.mockReset().mockResolvedValue({ txid: null });
      failing.delete(name);
      await answered();
      await vi.advanceTimersByTimeAsync(100);
      expect(sent()).toEqual(['Kitchen']);
    },
  );

  it.each(['tags', 'compatibility'])(
    'gets a change at once although %s returned just before, once what waited then got through',
    async (name) => {
      const answered = () => (name === 'compatibility' ? check() : ask(name));
      for (const [last, change] of [
        ['1', 'Kitchen'],
        ['2', 'Garden'],
      ] as const) {
        mocks.send.mockReset().mockImplementation(lost);
        failing.add(name);
        create(last, change);
        await vi.advanceTimersByTimeAsync(11_000);
        await answered();
        mocks.send.mockReset().mockResolvedValue({ txid: null });
        failing.delete(name);
        await answered();
        await vi.advanceTimersByTimeAsync(100);
        expect(sent()).toEqual([change]);
      }
    },
  );

  /** Has the check, or a table, fail once and then get through. */
  async function comeBack(name = 'compatibility') {
    const answered = () => (name === 'compatibility' ? check() : ask(name));
    failing.add(name);
    await answered();
    failing.delete(name);
    await answered();
    await vi.advanceTimersByTimeAsync(100);
  }
  /**
   * Has the device fail to remove the next change that is done. That is asked twice: as the server
   * answers, and by the outbox library after that, which `first` leaves to fail alone.
   */
  function failToRemove({ first }: { first: 'fails' | 'works' }) {
    const remove = mocks.stored.delete.bind(mocks.stored);
    const answers = [first === 'works', false];
    vi.spyOn(mocks.stored, 'delete').mockImplementation((key) => {
      if (answers.shift() === false) throw new DOMException('Could not write', 'UnknownError');
      return remove(key);
    });
  }

  it('gets the next change at once although it returned while the one before streamed', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    // The stream never brings it, so the next waits for 30 seconds.
    mocks.send.mockImplementation(lost).mockResolvedValueOnce({ txid: 7 });
    create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sent()).toEqual(['Kitchen']);
    await comeBack();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(new Set(sent())).toEqual(new Set(['Kitchen', 'Garden']));
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    await comeBack();
    expect(sent()).toEqual(['Garden']);
  });

  it('gets a change at once although it returned while one was made that could not be stored', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let refuse = () => {};
    mocks.setting = new Promise((_, reject) => {
      refuse = () => reject(new DOMException('Full', 'QuotaExceededError'));
    });
    const unstored = expect(create('1', 'Kitchen').isPersisted.promise).rejects.toThrow();
    await comeBack();
    refuse();
    await unstored;
    mocks.setting = Promise.resolve();
    mocks.send.mockReset().mockImplementation(lost);
    create('2', 'Garden');
    await vi.advanceTimersByTimeAsync(11_000);
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    await comeBack();
    expect(sent()).toEqual(['Garden']);
  });

  it.each(['tags', 'compatibility'])(
    'gets a change at once although a return by %s was held back until just then',
    async (name) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      await waitLong();
      await comeBack(name);
      await comeBack(name);
      expect(sent()).toEqual(['Kitchen']);
      mocks.send.mockReset().mockResolvedValue({ txid: null });
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      // Its requests alone fail, and it still waits as the 30 seconds are over.
      mocks.send.mockReset().mockImplementation(lost);
      create('3', 'Attic');
      await vi.advanceTimersByTimeAsync(32_000);
      await ask('tags');
      await vi.advanceTimersByTimeAsync(100);
      mocks.send.mockReset().mockResolvedValue({ txid: null });
      await comeBack(name);
      expect(sent()).toEqual(['Attic']);
    },
  );

  /** Has the outbox try the first change by itself, with no answer until the result is called. */
  async function hangTry() {
    let lose = () => {};
    mocks.send.mockReset().mockImplementation(lost);
    mocks.send.mockImplementationOnce(async () => {
      await request();
      return new Promise((_, reject) => {
        lose = () => reject(new TypeError('Failed to fetch'));
      });
    });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(100);
    return () => lose();
  }

  it('gets a second try of a change that left before the last of several tables was back', async () => {
    await waitLong();
    await comeBack('tags');
    await comeBack('projects');
    const lose = await hangTry();
    await comeBack('tags');
    await vi.advanceTimersByTimeAsync(31_000);
    // Back before the change left, and the first to tell now that the time is over.
    await ask('projects');
    expect(sent()).toEqual(['Kitchen']);
    lose();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen', 'Kitchen']);
  });

  it('gets no second try of a change that left after a table was back, told of later', async () => {
    await waitLong();
    await comeBack('tags');
    await comeBack('tags');
    const lose = await hangTry();
    await vi.advanceTimersByTimeAsync(31_000);
    await ask('tags');
    expect(sent()).toEqual(['Kitchen']);
    lose();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets the next change after a held back return although the outbox stopped before it', async () => {
    await waitLong();
    await comeBack();
    await comeBack();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    failToRemove({ first: 'works' });
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it.each([
    ['got through', 'fails'],
    ['got through', 'works'],
    ['was refused', 'fails'],
    ['was refused', 'works'],
  ] as const)(
    'gets the next change although the device cannot remove the one that %s (and at first %s)',
    async (outcome, first) => {
      const isRefused = outcome === 'was refused';
      await waitLong();
      const refusal = await answer(400, { refused: true });
      mocks.send.mockReset().mockResolvedValue({ txid: null });
      if (isRefused) mocks.send.mockRejectedValueOnce(refusal);
      failToRemove({ first });
      // By the outbox's own timer, which leaves none behind.
      while (sent().length === 0) await vi.advanceTimersByTimeAsync(1000);
      await vi.advanceTimersByTimeAsync(1000);
      expect(sent()).toEqual(['Kitchen', 'Garden']);
      expect(status.getSyncStatus().pending).toBe(0);
      expect(names()).toEqual([]);
      // Left there, it would be sent again by the next page, over anything newer.
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.stored.size).toBe(0);
    },
  );

  it.each([403, 500])(
    'gets a change that is answered with %i again although the device could not store that',
    async (code) => {
      const failure = await answer(code, { refused: false });
      let failed = vi.fn();
      mocks.send.mockImplementationOnce(async () => {
        failed = failToStoreOnce();
        throw failure;
      });
      create('1', 'Kitchen');
      create('2', 'Garden');
      await vi.advanceTimersByTimeAsync(5000);
      expect(failed).toHaveBeenCalledOnce();
      expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
      expect(mocks.stored.size).toBe(0);
    },
  );

  it('gets a change no more often from a device that stays full', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(sent()).toHaveLength(1));
    const full = Promise.reject(new DOMException('Full', 'QuotaExceededError'));
    full.catch(() => {});
    mocks.setting = full;
    await vi.advanceTimersByTimeAsync(60_000);
    // After 0, 1, 3, 7, 15 and 31 seconds, as from one that is not.
    expect(sent()).toHaveLength(6);
    expect(mocks.stored.size).toBe(1);
  });

  it('gets a change no more once another tab has deleted the outbox', async () => {
    await waitLong();
    mocks.stored.clear();
    // The next try finds it gone.
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent()).toEqual(['Kitchen']);
    expect(mocks.stored.size).toBe(0);
  });

  it.each([403, 500])(
    'gets a change that is answered with %i a few times a minute at most while it comes and goes',
    async (code) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      await waitLong();
      mocks.send.mockRejectedValue(await answer(code, { refused: false }));
      for (let second = 0; second < 60; second += 1) {
        if (second % 2 === 0) failing.add('compatibility');
        else failing.delete('compatibility');
        await check();
        await vi.advanceTimersByTimeAsync(1000);
      }
      // One of the outbox's own, and one for each half minute.
      expect(sent().length).toBeLessThanOrEqual(3);
      expect(mocks.stored.size).toBe(2);
    },
  );

  it('tries once when it comes back while the outbox waits, also if that fails', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets one try of a change whose own check finds it back, also if that fails', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    failing.clear();
    failing.add('workspaces');
    mocks.send.mockReset().mockImplementation(request);
    // The outbox's next try is the first to ask.
    while (sent().length === 0) await vi.advanceTimersByTimeAsync(1000);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen']);
  });

  it('gets a change that it fails on a few times a minute at most while tables fail', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await waitLong();
    for (let second = 0; second < 120; second += 1) {
      for (const [index, table] of ['tags', 'projects', 'tasks'].entries())
        if ((second + index) % 2 === 0) failing.add(table);
        else failing.delete(table);
      await Promise.all(['tags', 'projects', 'tasks'].map(ask));
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(sent().length).toBeLessThanOrEqual(6);
  });

  it('gets nothing of an account that is signing out', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    localStorage.setItem('throw-account-removed:user-1', 'true');
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual([]);
  });

  it.each([
    ['always', () => true],
    ['now and then', (second: number) => second % 2 === 0],
  ])('does not hurry a blocked change while a table fails %s', async (_, fails) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    mocks.send.mockRejectedValue(await answer(403, { refused: false }));
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(status.getSyncStatus().blocked).not.toBeNull());
    for (let second = 0; second < 60; second += 1) {
      if (fails(second)) failing.add('projects');
      else failing.delete('projects');
      await Promise.all([ask('tags'), ask('projects')]);
      await vi.advanceTimersByTimeAsync(1000);
    }
    // After 0, 1, 3, 7, 15 and 31 seconds, as the outbox does by itself.
    expect(sent()).toHaveLength(6);
  });

  it('gets a change that the server itself refuses once, and then the next', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    mocks.send.mockRejectedValueOnce(await answer(400, { refused: true }));
    failing.clear();
    await check();
    for (let second = 0; second < 5; second += 1) {
      await ask('tags');
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    expect(mocks.stored.size).toBe(0);
  });

  it('gets nothing from a tab without the outbox', async () => {
    await waitLong();
    mocks.follows = true;
    await load();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    failing.add('compatibility');
    await check();
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual([]);
    expect(mocks.stored.size).toBe(2);
  });

  it.each([
    ['before', () => signOut()],
    [
      'as',
      () =>
        mocks.send.mockImplementationOnce(async () => {
          const { ChangeHeldError } = await import('./signOutMark');
          signOut();
          throw new ChangeHeldError();
        }),
    ],
  ])(
    'gets a change at once although it returned while that was held for a sign-out, %s its first try',
    async (_, hold) => {
      vi.spyOn(Math, 'random').mockReturnValue(0);
      let answerNow = (_: object) => {};
      mocks.send.mockImplementation(lost).mockReturnValueOnce(
        new Promise((resolve) => {
          answerNow = resolve;
        }),
      );
      create('1', 'Kitchen');
      create('2', 'Garden');
      await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
      hold();
      answerNow({ txid: null });
      await vi.advanceTimersByTimeAsync(100);
      await comeBack();
      mocks.send.mockClear();
      stay();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(new Set(sent())).toEqual(new Set(['Garden']));
      mocks.send.mockReset().mockResolvedValue({ txid: null });
      await comeBack();
      expect(sent()).toEqual(['Garden']);
    },
  );

  it('does not hold back what a sign-out did, once that is called off', async () => {
    await waitLong();
    await comeBack();
    await comeBack();
    signOut();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual([]);
    stay();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('gets no second try that was due already when its account began to sign out', async () => {
    await waitLong();
    await comeBack('tags');
    await comeBack('projects');
    const lose = await hangTry();
    await comeBack('tags');
    await vi.advanceTimersByTimeAsync(31_000);
    await ask('projects');
    signOut();
    mocks.send.mockResolvedValue({ txid: null });
    lose();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent()).toEqual(['Kitchen']);
    stay();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Kitchen', 'Garden']);
  });

  it('gets nothing of an account that signed out while it was away', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    await collections.clearLocalData(async () => true);
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    failing.clear();
    await check();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(sent()).toEqual([]);
    expect(mocks.stored.size).toBe(0);
  });

  it('is left alone from the step on at which its account has signed in again', async () => {
    failing.add('compatibility');
    await waitLong();
    await collections.clearLocalData(async () => {
      // The new session has queued one by now.
      mocks.stored.set('tx:new', '{}');
      return false;
    });
    expect([...mocks.stored.keys()]).toEqual(['tx:new']);
  });

  it('gets nothing while it speaks another protocol, and all of it once it does not', async () => {
    failing.add('compatibility');
    await waitLong();
    await check();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    const range = { min: 2, max: 2 };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(range)));
    await check();
    await vi.advanceTimersByTimeAsync(5000);
    expect(status.getSyncStatus().incompatibility).toBe('client-too-old');
    expect(sent()).toEqual([]);
    Object.assign(range, { min: 1, max: 1 });
    await check();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
  });

  it('has an outbox that could not be read, read again', async () => {
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
    mocks.reading = Promise.reject(new DOMException('Unreadable', 'UnknownError'));
    mocks.reading.catch(() => {});
    await load();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    mocks.reading = Promise.resolve();
    failing.add('compatibility');
    await check();
    failing.clear();
    await check();
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  });
});

describe('a connection or an app that comes back during a try', () => {
  const online = () => window.dispatchEvent(new Event('online'));
  /** How often the change's request has left, and how often the check of the server was made. */
  let left = 0;
  let checks = 0;
  /** What becomes of the request, and what the check waits for. */
  let outcome: () => Promise<Response>;
  let checking: Promise<unknown>;
  const refusal = async () => new Response('<h1>Forbidden</h1>', { status: 403 });
  const loss = () => Promise.reject<Response>(new TypeError('Failed to fetch'));

  beforeEach(() => {
    left = 0;
    checks = 0;
    outcome = refusal;
    checking = Promise.resolve();
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/compatibility')) {
        checks += 1;
        await checking;
        return new Response(JSON.stringify({ min: 1, max: 1 }));
      }
      left += 1;
      return outcome();
    });
    mocks.send.mockImplementation(async () => {
      const response = await compatibility.compatibleFetch('https://throw.example/api/workspaces', {
        method: 'POST',
      });
      if (!response.ok) throw await answer(response.status, { refused: false });
      return { txid: null };
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** A change that has failed so often that it waits for about a minute, up to just before a try. */
  async function failedOften() {
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(left).toBe(1));
    await vi.advanceTimersByTimeAsync(90_000);
    const before = left;
    while (left === before) await vi.advanceTimersByTimeAsync(1000);
    left = 0;
  }

  /** Has the next try end only when it is told to. */
  function holdTry(end: () => Promise<Response>) {
    const held = Promise.withResolvers<void>();
    outcome = async () => {
      await held.promise;
      return end();
    };
    return () => {
      outcome = async () => new Response('{}');
      held.resolve();
    };
  }

  it.each([
    ['is refused', 'the connection', refusal, online],
    ['is refused', 'the app', refusal, () => document.dispatchEvent(new Event('visibilitychange'))],
    // The check before the request still counts, and no table has failed: only the connection tells.
    ['is lost', 'the connection', loss, online],
  ])('sends the change at once if that try %s (%s)', async (_, __, end, comesBack) => {
    await failedOften();
    const finish = holdTry(end);
    while (left === 0) await vi.advanceTimersByTimeAsync(1000);
    comesBack();
    await vi.advanceTimersByTimeAsync(100);
    expect(left).toBe(1);
    finish();
    await vi.advanceTimersByTimeAsync(200);
    expect(left).toBe(2);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false, blocked: null });
  });

  it('sends the change at once if that asks whether the server is there, after a refusal', async () => {
    await failedOften();
    outcome = async () => {
      const held = Promise.withResolvers<void>();
      checking = held.promise;
      setTimeout(held.resolve, 5000);
      return refusal();
    };
    while (left === 0) await vi.advanceTimersByTimeAsync(1000);
    const asked = checks;
    online();
    outcome = async () => new Response('{}');
    await vi.advanceTimersByTimeAsync(1000);
    expect({ left, checks }).toEqual({ left: 1, checks: asked });
    await vi.advanceTimersByTimeAsync(5000);
    expect(left).toBe(2);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  });

  it.each([
    ['refused', refusal],
    ['lost', loss],
  ])('costs one more request at most, however often it does so (%s)', async (_, end) => {
    await failedOften();
    const finish = holdTry(end);
    while (left === 0) await vi.advanceTimersByTimeAsync(1000);
    for (let count = 0; count < 5; count += 1) {
      online();
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(100);
    }
    finish();
    outcome = end;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(left).toBe(2);
  });

  it('sends the change at once if that try finds no server before it can send it', async () => {
    await failedOften();
    const held = Promise.withResolvers<void>();
    checking = held.promise;
    const asked = checks;
    while (checks === asked) await vi.advanceTimersByTimeAsync(1000);
    online();
    online();
    checking = Promise.resolve();
    outcome = async () => new Response('{}');
    held.reject(new TypeError('Failed to fetch'));
    await vi.advanceTimersByTimeAsync(200);
    expect(left).toBe(1);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  });

  it.each([
    ['is refused', () => Promise.resolve(), { left: 1, checks: 2 }],
    ['finds no server', () => loss(), { left: 0, checks: 1 }],
  ])(
    'costs no more than the try it starts itself when none is under way, if that %s',
    async (_, check, cost) => {
      // The longest wait, of 78 seconds, so that the last check no longer counts by then.
      vi.spyOn(Math, 'random').mockReturnValue(1);
      await failedOften();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(left).toBe(0);
      const asked = checks;
      checking = check();
      checking.catch(() => {});
      online();
      await vi.advanceTimersByTimeAsync(20_000);
      expect({ left, checks: checks - asked }).toEqual(cost);
    },
  );

  it('gives no second try to a change that had yet to leave', async () => {
    await failedOften();
    const held = Promise.withResolvers<void>();
    checking = held.promise;
    const asked = checks;
    // A refusal has the next try ask first whether the server is there.
    while (checks === asked) await vi.advanceTimersByTimeAsync(1000);
    online();
    await vi.advanceTimersByTimeAsync(100);
    expect(left).toBe(0);
    held.resolve();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(left).toBe(1);
  });

  it('does not send the change once the connection is only lost', async () => {
    await failedOften();
    const finish = holdTry(loss);
    while (left === 0) await vi.advanceTimersByTimeAsync(1000);
    const connected = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    // As Android tells of either.
    online();
    connected.mockReturnValue(true);
    finish();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(left).toBe(1);
  });

  it('does not send the change again when only a table comes back', async () => {
    await failedOften();
    const finish = holdTry(refusal);
    while (left === 0) await vi.advanceTimersByTimeAsync(1000);
    const failing = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    failing.mockResolvedValue(new Response('[]', { headers: { 'electric-handle': 'log' } }));
    const answering = fetch;
    vi.stubGlobal('fetch', (url: string) =>
      url.includes('/shapes/') ? failing() : answering(url),
    );
    const ask = () =>
      compatibility
        .compatibleShapeFetch('https://throw.example/api/shapes/tags')
        .catch(() => undefined);
    await ask();
    await ask();
    expect(failing).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(left).toBe(1);
  });
});

describe('while its account is signing out, the outbox', () => {
  const lost = () => Promise.reject(new TypeError('Failed to fetch'));
  const online = () => window.dispatchEvent(new Event('online'));
  const retries = () =>
    [...mocks.stored.values()].map((value) => Number(JSON.parse(value).retryCount));

  /** Two changes, the first of which has failed so often that the next try is far off. */
  async function waitLong() {
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    await vi.advanceTimersByTimeAsync(90_000);
    const tries = sent().length;
    while (sent().length === tries) await vi.advanceTimersByTimeAsync(1000);
    mocks.send.mockReset().mockResolvedValue({ txid: null });
  }

  /** The next request, which is answered when the test says so. */
  function answerLater(request = mocks.send) {
    let answerNow = (_: object) => {};
    request.mockReturnValueOnce(
      new Promise((resolve) => {
        answerNow = resolve;
      }),
    );
    return () => answerNow({ txid: null });
  }

  /** One write of two changes, each with a request of its own. */
  const createBoth = (...names: string[]) => {
    collections
      .write(() => {
        for (const [index, name] of names.entries())
          collections.workspacesCollection.insert({
            id: `019bd4c0-0000-7000-8000-00000000000${index + 1}`,
            name,
            position: `a${index + 1}`,
          });
      })
      .isPersisted.promise.catch(() => {});
  };

  /** What waited is as it was: on the screen, in the outbox, and neither failed nor reported. */
  function expectUnharmed(failures: number[]) {
    expect(names().sort()).toEqual(['Garden', 'Kitchen']);
    expect(retries()).toEqual(failures);
    expect(status.getSyncStatus()).toMatchObject({ pending: 2, blocked: null });
    expect(mocks.toast).not.toHaveBeenCalled();
  }

  async function expectSentAtOnce(all = ['Kitchen', 'Garden']) {
    stay();
    await vi.advanceTimersByTimeAsync(100);
    expect(sent()).toEqual(all);
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(mocks.toast).not.toHaveBeenCalled();
  }

  it('does not send at its own next try, and does so at once if the account stays', async () => {
    await waitLong();
    const failures = retries();
    signOut();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toEqual([]);
    expectUnharmed(failures);
    await expectSentAtOnce();
  });

  it('does not wait for its next try if the account stays', async () => {
    await waitLong();
    signOut();
    await vi.advanceTimersByTimeAsync(100);
    await expectSentAtOnce();
  });

  it('does not send as the device has a connection again', async () => {
    await waitLong();
    const failures = retries();
    signOut();
    online();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual([]);
    expectUnharmed(failures);
    await expectSentAtOnce();
  });

  it('does not send the next change once the one on its way is through', async () => {
    const answerNow = answerLater();
    create('1', 'Kitchen');
    create('2', 'Garden');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(2));
    signOut();
    answerNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen']);
    expect(retries()).toEqual([0]);
    await expectSentAtOnce();
  });

  it('does not send the rest of a write once its first change is through', async () => {
    const answerNow = answerLater();
    createBoth('Kitchen', 'Garden');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    signOut();
    answerNow();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen']);
    expect(retries()).toEqual([0]);
    // And not the first again, which could go over something newer by now.
    await expectSentAtOnce();
  });

  it('does not send what another tab left as it closed', async () => {
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
    mocks.follows = true;
    await load();
    mocks.send.mockReset().mockResolvedValue({ txid: null });
    signOut();
    mocks.follows = false;
    mocks.release();
    await vi.advanceTimersByTimeAsync(RELOAD_MS + 60_000);
    expect(status.getSyncStatus().sharedTab).toBe(false);
    expect(sent()).toEqual([]);
    expect(names()).toEqual(['Kitchen']);
    await expectSentAtOnce(['Kitchen']);
  });

  it('does not send a change that was waiting for a slow compatibility check', async () => {
    let checked = () => {};
    const left = vi.fn();
    vi.stubGlobal('fetch', async (url: string) => {
      if (!url.endsWith('/compatibility')) {
        left();
        return new Response('{"txid":null}');
      }
      await new Promise<void>((resolve) => {
        checked = resolve;
      });
      return new Response('{"min":1,"max":1}');
    });
    mocks.send.mockImplementation(() =>
      compatibility
        .compatibleFetch('https://throw.example/api/workspaces', { method: 'POST' })
        .then((response) => response.json()),
    );
    try {
      create('1', 'Kitchen');
      await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
      signOut();
      checked();
      await vi.advanceTimersByTimeAsync(5000);
      expect(left).not.toHaveBeenCalled();
      expect(retries()).toEqual([0]);
      stay();
      await vi.advanceTimersByTimeAsync(100);
      expect(left).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      expect(mocks.toast).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('waits too while the changes are counted again, and goes on if that stops it', async () => {
    await waitLong();
    setMark('counting 1');
    online();
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent()).toEqual([]);
    expect(() => create('3', 'Attic')).toThrow('signing out');
    mocks.toast.mockClear();
    await expectSentAtOnce();
  });

  it('says when this tab can save no more, once what it was saving is stored', async () => {
    expect(mocks.saving).toBe(true);
    let store = () => {};
    mocks.setting = new Promise<void>((resolve) => {
      store = resolve;
    });
    mocks.send.mockImplementation(lost);
    create('1', 'Kitchen');
    setMark('counting 1');
    await vi.advanceTimersByTimeAsync(100);
    expect(mocks.saving).toBe(true);
    store();
    await vi.waitFor(() => expect(mocks.saving).toBe(false));
    expect(mocks.stored.size).toBe(1);
    stay();
    await vi.waitFor(() => expect(mocks.saving).toBe(true));
  });

  it('lets a tab without it send the change it is at, for the count, but not once it leaves', async () => {
    mocks.follows = true;
    await load();
    const answerFirst = answerLater();
    createBoth('Kitchen', 'Garden', 'Attic');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    setMark('counting 1');
    const answerNext = answerLater();
    answerFirst();
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden']));
    expect(mocks.saving).toBe(true);
    signOut();
    answerNext();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen', 'Garden']);
    stay();
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Garden', 'Attic']));
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0));
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('waits with a change that is sent directly by a tab which got the outbox since', async () => {
    mocks.follows = true;
    await load();
    const { ChangeHeldError, refuseHeld } = await import('./signOutMark');
    const answerFirst = answerLater();
    createBoth('Kitchen', 'Garden');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    mocks.follows = false;
    mocks.release();
    await vi.advanceTimersByTimeAsync(RELOAD_MS + 1000);
    await vi.waitFor(() => expect(status.getSyncStatus().sharedTab).toBe(false));
    setMark('counting 1');
    // As the request does right before it leaves.
    let refusals = 0;
    mocks.send.mockImplementation(async () => {
      try {
        refuseHeld();
      } catch (error) {
        expect(error).toBeInstanceOf(ChangeHeldError);
        refusals += 1;
        // Or a loop would never end.
        if (refusals < 50) throw error;
      }
      return { txid: null };
    });
    answerFirst();
    await vi.advanceTimersByTimeAsync(1000);
    expect(refusals).toBe(1);
    stay();
    await vi.waitFor(() => expect(status.getSyncStatus().pending).toBe(0));
    expect(refusals).toBe(1);
  });

  it('never sends what a tab without it held back, but does send its next change', async () => {
    mocks.follows = true;
    await load();
    const answerNow = answerLater();
    createBoth('Kitchen', 'Garden');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
    signOut();
    answerNow();
    await vi.advanceTimersByTimeAsync(100);
    mocks.deleted();
    stay();
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent()).toEqual(['Kitchen']);
    expect(status.getSyncStatus().pending).toBe(0);
    expect(mocks.toast).not.toHaveBeenCalled();
    create('3', 'Attic');
    await vi.waitFor(() => expect(sent()).toEqual(['Kitchen', 'Attic']));
  });

  it('sends nothing once the account has left, though its mark is gone', async () => {
    await waitLong();
    signOut();
    online();
    await vi.advanceTimersByTimeAsync(100);
    mocks.gone = true;
    stay();
    online();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('never sends what the sign-out deleted, also if the account signs in again', async () => {
    await waitLong();
    signOut();
    mocks.stored.clear();
    mocks.deleted();
    stay();
    online();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sent()).toEqual([]);
    expect(mocks.toast).not.toHaveBeenCalled();
    // What is made since is the account's again.
    create('3', 'Attic');
    await vi.waitFor(() => expect(sent()).toEqual(['Attic']));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
  });
});

it('opens without an outbox it cannot read, and sends it on returning to the app', async () => {
  mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
  create('1', 'Kitchen');
  await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
  mocks.reading = Promise.reject(new DOMException('Unreadable', 'UnknownError'));
  mocks.reading.catch(() => {});
  await load();
  mocks.send.mockReset().mockResolvedValue({ txid: null });
  mocks.reading = Promise.resolve();
  window.dispatchEvent(new Event('online'));
  await vi.waitFor(() => expect(sent()).toEqual(['Kitchen']));
  await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
});

describe('changes to one row', () => {
  const id = '019bd4c0-0000-7000-8000-0000000000aa';
  const other = '019bd4c0-0000-7000-8000-0000000000bb';
  const createdAt = '2026-12-01T08:00:00.000Z';
  const task = {
    id,
    workspaceId: other,
    projectId: other,
    number: 1,
    title: 'Bake',
    description: [],
    priority: 3,
    size: null,
    statusId: other,
    parentId: null,
    primaryTagId: null,
    position: 'a0',
    createdAt,
    closedAt: null,
    deletedAt: null,
    descriptionVersion: null,
  };
  const reminder = {
    taskId: id,
    userId: 'user-1',
    workspaceId: other,
    kind: 'time',
    startsAt: '2027-01-01T08:00',
    timeZone: null,
    recurrence: null,
    nextAt: '2027-01-01T08:00',
    snoozedUntil: null,
    lastFiredAt: null,
  };
  const comment = {
    id,
    workspaceId: other,
    projectId: other,
    taskId: id,
    userId: 'user-1',
    body: [{ id: 'a', type: 'paragraph', content: [{ type: 'text', text: 'Old', styles: {} }] }],
    createdAt,
    editedAt: null,
  };
  const edited = [{ ...comment.body[0], content: [{ type: 'text', text: 'New', styles: {} }] }];
  const project = {
    id,
    workspaceId: other,
    name: 'Garden',
    color: 'green',
    icon: 'folder',
    position: 'a0',
    priorityNames: ['', '', '', '', ''],
    key: 'GAR',
    deletedAt: null,
  };
  const defaultStatus = {
    id,
    workspaceId: other,
    projectId: other,
    name: 'Doing',
    category: 'active',
    color: null,
    position: 'a0',
    isDefault: true,
  };
  type Name = 'tasks' | 'reminders' | 'comments' | 'projects' | 'statuses';
  const rows = {
    tasks: task,
    reminders: reminder,
    comments: comment,
    projects: project,
    statuses: defaultStatus,
  };
  const collection = (name: Name) =>
    collections[`${name}Collection`] as unknown as {
      get(id: string): Record<string, unknown> | undefined;
      update(id: string, change: (draft: object) => void): void;
      delete(id: string): void;
      _state: { syncedData: Map<string, object> };
    };
  /** What the server has, as this page knows it. */
  const sync = () => {
    for (const name of Object.keys(rows) as Name[])
      collection(name)._state.syncedData.set(id, { ...rows[name] });
  };
  const change = (name: Name, changes: object) =>
    void collections
      .write(() => collection(name).update(id, (draft) => void Object.assign(draft, changes)))
      .isPersisted.promise.catch(() => {});
  const remove = (name: Name) =>
    void collections.write(() => collection(name).delete(id)).isPersisted.promise.catch(() => {});
  const shown = (name: Name) => collection(name).get(id);
  const offline = () => mocks.request.mockRejectedValue(new TypeError('Failed to fetch'));
  const reconnect = () => {
    mocks.request.mockReset().mockResolvedValue({ txid: null, refused: [] });
    window.dispatchEvent(new Event('online'));
  };

  const requests = () => mocks.request.mock.calls.map(([, , body]) => body);

  /** One tab makes the older change offline and closes. The next makes its own right after. */
  async function leaveBoth(older: () => void, newer: () => void, left = 2) {
    offline();
    sync();
    older();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
    mocks.follows = true;
    await load();
    sync();
    mocks.follows = false;
    mocks.release();
    await vi.advanceTimersByTimeAsync(RELOAD_MS / 10);
    newer();
    await vi.waitFor(() => expect(status.getSyncStatus().sharedTab).toBe(false));
    await vi.waitFor(() => expect(mocks.stored.size).toBe(left));
    await vi.advanceTimersByTimeAsync(100);
  }
  async function reload() {
    await load();
    sync();
    // The first try of the page ends, so that what comes next is not lost on it.
    await vi.advanceTimersByTimeAsync(0);
  }

  it('shows both, also after a reload', async () => {
    await leaveBoth(
      () => change('tasks', { title: 'Older' }),
      () => change('tasks', { priority: 1 }),
    );
    expect(shown('tasks')).toMatchObject({ title: 'Older', priority: 1 });
    await reload();
    expect(shown('tasks')).toMatchObject({ title: 'Older', priority: 1 });
    // An edit of what shows replaces it, though the change on top was made without it.
    change('tasks', { title: 'Newest' });
    reconnect();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(requests()).toMatchObject([
      { changes: { title: { before: 'Bake', after: 'Older' } } },
      { changes: { priority: { before: 3, after: 1 } } },
      { changes: { title: { before: 'Older', after: 'Newest' } } },
    ]);
  });

  it('keeps the older schedule of a reminder that the newer one snoozes', async () => {
    const snoozedUntil = new Date('2027-01-02T08:00:00Z');
    await leaveBoth(
      () => change('reminders', { startsAt: '2027-01-01T09:00', nextAt: '2027-01-01T09:00' }),
      () => change('reminders', { snoozedUntil }),
    );
    reconnect();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(requests().at(-1)).toMatchObject({ startsAt: '2027-01-01T09:00', snoozedUntil });
  });

  it('sends the newer status over an older one', async () => {
    const doing = '019bd4c0-0000-7000-8000-0000000000cc';
    const done = '019bd4c0-0000-7000-8000-0000000000dd';
    await leaveBoth(
      () => change('tasks', { statusId: done, closedAt: createdAt }),
      () => change('tasks', { statusId: doing }),
    );
    expect(shown('tasks')).toMatchObject({ statusId: doing, closedAt: null });
    reconnect();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(requests().at(-1)).toMatchObject({
      changes: { statusId: { before: done, after: doing } },
    });
  });

  it('forgets a newer place in a column that the older one took the task out of', async () => {
    const done = '019bd4c0-0000-7000-8000-0000000000dd';
    await leaveBoth(
      () => change('tasks', { statusId: done, closedAt: createdAt, position: 'b0' }),
      () => change('tasks', { position: 'a5' }),
      1,
    );
    expect(shown('tasks')).toMatchObject({ statusId: done, position: 'b0' });
    expect(status.getSyncStatus().pending).toBe(1);
    reconnect();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(requests()).toHaveLength(1);
    expect(status.getSyncStatus().pending).toBe(0);
  });

  it('keeps a row deleted that the older one deleted', async () => {
    await leaveBoth(
      () => remove('comments'),
      () => change('comments', { editedAt: createdAt }),
    );
    expect(shown('comments')).toBeUndefined();
    await reload();
    expect(shown('comments')).toBeUndefined();
  });

  it('shows a reminder set again, which the server saves though the older one deleted it', async () => {
    const snoozedUntil = new Date('2027-01-02T08:00:00Z');
    await leaveBoth(
      () => remove('reminders'),
      () => change('reminders', { snoozedUntil }),
    );
    expect(shown('reminders')).toMatchObject({ snoozedUntil });
    reconnect();
    await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
    expect(mocks.request.mock.calls.map(([name]) => name).slice(-2)).toEqual([
      'deleteReminder',
      'saveReminder',
    ]);
  });

  describe('of which the server refuses the older one', () => {
    /** Queues changes offline. The server then answers the first, and is gone again. */
    async function refuse(
      first: () => Promise<unknown>,
      reloads: boolean,
      ...queue: (() => void)[]
    ) {
      offline();
      sync();
      for (const make of queue) {
        make();
        await vi.advanceTimersByTimeAsync(10);
      }
      await vi.waitFor(() => expect(mocks.stored.size).toBe(queue.length));
      if (reloads) await reload();
      offline();
      mocks.request.mockClear().mockImplementationOnce(first);
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(mocks.stored.size).toBe(queue.length - 1));
      await vi.advanceTimersByTimeAsync(100);
    }
    const refusal = async (code: number) => {
      const error = await answer(code, { refused: true });
      return () => Promise.reject(error);
    };

    it.each([false, true])('drops it for good (queued before a reload: %s)', async (reloads) => {
      await refuse(
        await refusal(409),
        reloads,
        () => change('projects', { key: 'TAKEN' }),
        () => change('projects', { name: 'Yard' }),
      );
      expect(shown('projects')).toMatchObject({ key: 'GAR', name: 'Yard' });
      await reload();
      expect(shown('projects')).toMatchObject({ key: 'GAR', name: 'Yard' });
    });

    it.each([false, true])(
      'sends a later edit of the field (another device’s first: %s)',
      async (theirs) => {
        await refuse(
          await refusal(400),
          false,
          () => change('tasks', { title: 'Refused' }),
          () => change('tasks', { title: 'Mine' }),
        );
        if (theirs) collection('tasks')._state.syncedData.set(id, { ...task, title: 'Theirs' });
        expect(shown('tasks')).toMatchObject({ title: 'Mine' });
        reconnect();
        await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
        // The server applies it, or refuses it if another device changed the title (ADR 0005).
        expect(requests()).toMatchObject([
          { changes: { title: { before: 'Bake', after: 'Mine' } } },
        ]);
      },
    );

    it.each([false, true])(
      'drops a refused field (queued before a reload: %s)',
      async (reloads) => {
        await refuse(
          async () => ({ txid: null, refused: [{ field: 'title', reason: 'stale' }] }),
          reloads,
          () => change('tasks', { title: 'Refused', size: 2 }),
          () => change('tasks', { priority: 1 }),
        );
        expect(shown('tasks')).toMatchObject({ title: 'Bake', size: 2, priority: 1 });
        await reload();
        expect(shown('tasks')).toMatchObject({ title: 'Bake', size: 2, priority: 1 });
      },
    );

    it('drops what the refused request would have changed in another row', async () => {
      collection('statuses')._state.syncedData.set(other, { ...defaultStatus, id: other });
      const { statusesCollection, write } = collections;
      await refuse(
        await refusal(404),
        false,
        () =>
          void write(() => {
            // The server takes the flag from the first as it gives it to the second.
            statusesCollection.update(
              id,
              (draft) => void Object.assign(draft, { isDefault: false }),
            );
            statusesCollection.update(other, (draft) => {
              draft.isDefault = true;
              draft.name = 'Deleted elsewhere';
            });
          }).isPersisted.promise.catch(() => {}),
        () => change('statuses', { name: 'Building' }),
      );
      expect(shown('statuses')).toMatchObject({ name: 'Building', isDefault: true });
    });

    it('corrects one that is still being stored', async () => {
      offline();
      sync();
      change('tasks', { title: 'Refused' });
      await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
      let store = () => {};
      mocks.setting = new Promise<void>((resolve) => {
        store = resolve;
      });
      // IndexedDB keeps the order they were asked in, so the older value is stored first.
      mocks.replacing = mocks.setting;
      change('tasks', { title: 'Mine' });
      await vi.advanceTimersByTimeAsync(10);
      mocks.request.mockReset().mockImplementationOnce(await refusal(400));
      // The page closes before the next one has an answer.
      mocks.request.mockReturnValue(new Promise(() => {}));
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(mocks.toast).toHaveBeenCalled());
      store();
      await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
      await vi.advanceTimersByTimeAsync(100);
      const [stored] = [...mocks.stored.values()].map((value) => JSON.parse(value));
      expect(stored.mutations[0].original.title).toBe('Bake');
    });

    it.each([false, true])(
      'hides a row it did not create (queued before a reload: %s)',
      async (reloads) => {
        const made = '019bd4c0-0000-7000-8000-0000000000ee';
        await refuse(
          await refusal(404),
          reloads,
          () =>
            void collections
              .write(() => collections.commentsCollection.insert({ ...comment, id: made } as never))
              .isPersisted.promise.catch(() => {}),
          () =>
            void collections
              .write(() =>
                collections.commentsCollection.update(made, (draft) => {
                  draft.body = edited as never;
                }),
              )
              .isPersisted.promise.catch(() => {}),
        );
        expect(collections.commentsCollection.get(made)).toBeUndefined();
      },
    );

    it('shows a change again to a row that it did not delete', async () => {
      await leaveBoth(
        () => remove('comments'),
        () => change('comments', { body: edited }),
      );
      expect(shown('comments')).toBeUndefined();
      mocks.request.mockClear().mockImplementationOnce(await refusal(403));
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(mocks.stored.size).toBe(1));
      await vi.advanceTimersByTimeAsync(100);
      expect(shown('comments')).toMatchObject({ body: edited });
    });

    it('still sends the later one when it cannot be corrected on the device', async () => {
      mocks.replacing = Promise.reject(new DOMException('Full', 'QuotaExceededError'));
      mocks.replacing.catch(() => {});
      await refuse(
        await refusal(409),
        false,
        () => change('projects', { key: 'TAKEN' }),
        () => change('projects', { name: 'Yard' }),
      );
      await reload();
      reconnect();
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      expect(requests()).toEqual([{ name: 'Yard' }]);
    });
  });

  describe('that the server has taken, and which have not streamed back', () => {
    const queued = () => [...mocks.stored.keys()].filter((key) => key.startsWith('tx:'));
    const kept = () => [...mocks.stored.keys()].filter((key) => key.startsWith('taken:'));
    const accept = (response: object = {}) =>
      mocks.request.mockReset().mockResolvedValue({ txid: 9, refused: [], ...response });
    const tag = '019bd4c0-0000-7000-8000-0000000000ff';

    beforeEach(async () => {
      const at = { offset: '5_0' };
      mocks.device = new Map([
        ['tasks', { ...at, rows: [{ ...task, primaryTagId: tag }] }],
        ['reminders', { ...at, rows: [reminder] }],
        ['comments', { ...at, rows: [comment] }],
        ['projects', { ...at, rows: [project] }],
        [
          'statuses',
          { ...at, rows: [defaultStatus, { ...defaultStatus, id: other, isDefault: false }] },
        ],
        [
          'tags',
          {
            ...at,
            rows: [
              {
                id: tag,
                workspaceId: other,
                projectId: other,
                name: 'Herbs',
                parentId: null,
                icon: null,
                color: null,
                position: null,
              },
            ],
          },
        ],
      ]);
      await load();
      await vi.waitFor(() => expect(shown('comments')).toBeDefined());
    });

    /** Has the server take what `make` changes, and closes the page before it streams back. */
    async function take(make: () => void, response?: object) {
      accept(response);
      make();
      await vi.waitFor(() => expect(kept()).toHaveLength(1));
      expect(queued()).toEqual([]);
      mocks.request.mockReset();
      offline();
    }

    it('show on a page that opens offline, and are not sent again', async () => {
      await take(() => change('comments', { body: edited }));
      await load();
      expect(shown('comments')).toMatchObject({ body: edited });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mocks.request).not.toHaveBeenCalled();
      expect(status.getSyncStatus().pending).toBe(0);
    });

    it('are shown before the page can be used, however slow the device is', async () => {
      await take(() => change('comments', { body: edited }));
      let open = () => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      mocks.opening = async (id) => (id === 'comments' ? opened : undefined);
      let isLoaded = false;
      const loading = load().then(() => {
        isLoaded = true;
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(isLoaded).toBe(false);
      open();
      await loading;
      expect(shown('comments')).toMatchObject({ body: edited });
    });

    it('let the page open when the device stops answering, and show if it does after all', async () => {
      await take(() => change('comments', { body: edited }));
      let answer = () => {};
      const answered = new Promise<void>((resolve) => {
        answer = resolve;
      });
      mocks.opening = () => answered;
      mocks.silence = Promise.resolve();
      await load();
      expect(shown('comments')).toBeUndefined();
      expect(kept()).toHaveLength(1);
      answer();
      await vi.waitFor(() => expect(shown('comments')).toMatchObject({ body: edited }));
    });

    it('are left out once the device has rows that may be newer', async () => {
      await take(() => change('comments', { body: edited }));
      mocks.device?.set('comments', { offset: '7_0', rows: [comment] });
      await load();
      expect(shown('comments')).toMatchObject({ body: comment.body });
      await vi.waitFor(() => expect(kept()).toEqual([]));
    });

    it('do not include what was refused', async () => {
      await take(() => change('tasks', { title: 'Refused', size: 2 }), {
        refused: [{ field: 'title', reason: 'stale' }],
      });
      await load();
      expect(shown('tasks')).toMatchObject({ title: 'Bake', size: 2 });
    });

    describe('and which it had from a try whose answer was lost', () => {
      /** The first try is lost. The server then answers that it has it. */
      async function lose(make: () => void, response: object) {
        mocks.request
          .mockReset()
          .mockRejectedValueOnce(new TypeError('Failed to fetch'))
          .mockResolvedValue({ txid: null, refused: [], ...response });
        make();
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(2), { timeout: 5000 });
        await vi.waitFor(() => expect(queued()).toEqual([]));
        mocks.request.mockReset();
        offline();
      }
      const sent = () => kept().map((key) => JSON.parse(mocks.stored.get(key) ?? '').sent);
      const sentAt = { handle: 'log', offset: '5_0' };

      it('do not include what was refused', async () => {
        await lose(() => change('tasks', { title: 'Refused', size: 2 }), {
          appliedTxid: 9,
          refused: [{ field: 'title', reason: 'stale' }],
        });
        expect(sent()).toMatchObject([[{ txid: 9, sentAt }]]);
        await load();
        expect(shown('tasks')).toMatchObject({ title: 'Bake', size: 2 });
      });

      it('go by the transaction of their own rows, where a task’s tags changed', async () => {
        const assignment = { id: other, workspaceId: other, projectId: other };
        const add = () =>
          void collections
            .write(() =>
              collections.taskTagsCollection.insert({ ...assignment, taskId: id, tagId: tag }),
            )
            .isPersisted.promise.catch(() => {});
        await lose(add, { appliedSecondaryTagsTxid: 9 });
        expect(sent()).toMatchObject([[{ txid: 9 }]]);
        await load();
        expect([...collections.taskTagsCollection.values()]).toMatchObject([{ tagId: tag }]);
      });

      it('are left to the rows when the task’s own row did not change', async () => {
        await lose(() => change('tasks', { title: 'Bake bread' }), { appliedSecondaryTagsTxid: 9 });
        expect(sent()).toEqual([]);
      });
    });

    it('are replaced by the next edit, which the server compares with them', async () => {
      await take(() => change('tasks', { title: 'Bake bread' }));
      await load();
      change('tasks', { title: 'Bake bread today' });
      await vi.waitFor(() => expect(mocks.request).toHaveBeenCalled());
      expect(requests()).toMatchObject([
        { changes: { title: { before: 'Bake bread', after: 'Bake bread today' } } },
      ]);
    });

    it('include when a reminder rings, which the server works out', async () => {
      const startsAt = '2027-03-01T09:00';
      const moved = { startsAt, nextAt: startsAt };
      // This page has streamed a schedule that the device has not saved, and changes its zone.
      collection('reminders')._state.syncedData.set(id, { ...reminder, ...moved });
      await take(() => change('reminders', { timeZone: 'Europe/Helsinki' }));
      await load();
      expect(shown('reminders')).toMatchObject({ ...moved, timeZone: 'Europe/Helsinki' });
    });

    it('leave a snoozed reminder the next time that the server had moved it to', async () => {
      const nextAt = '2027-01-02T08:00';
      const daily = { ...reminder, recurrence: { frequency: 'daily', interval: 1 } };
      const snoozedUntil = new Date('2027-01-01T10:00:00.000Z');
      collection('reminders')._state.syncedData.set(id, daily);
      offline();
      change('reminders', { snoozedUntil });
      await vi.waitFor(() => expect(mocks.request).toHaveBeenCalled());
      // Back online, the ring streams and is saved before the snooze is sent.
      collection('reminders')._state.syncedData.set(id, { ...daily, nextAt });
      mocks.device?.set('reminders', { offset: '6_0', rows: [{ ...daily, nextAt }] });
      accept();
      window.dispatchEvent(new Event('online'));
      await vi.waitFor(() => expect(kept()).toHaveLength(1), { timeout: 5000 });
      offline();
      await load();
      expect(shown('reminders')).toMatchObject({ nextAt, snoozedUntil });
    });

    it('include what the server did along with them', async () => {
      const { statusesCollection, write } = collections;
      await take(
        () =>
          void write(() => {
            statusesCollection.update(id, (draft) => {
              draft.isDefault = false;
            });
            statusesCollection.update(other, (draft) => {
              draft.isDefault = true;
            });
          }),
      );
      await load();
      expect(shown('statuses')).toMatchObject({ isDefault: false });
      expect(collections.statusesCollection.get(other)).toMatchObject({ isDefault: true });
    });

    it.each([
      ['say that the server cleared its tasks', { tasksTxid: 9 }, null],
      ['leave its tasks alone when the server found none', {}, tag],
    ])('of a deleted tag, %s', async (_, response, primaryTagId) => {
      const { deleteTag } = await import('./tags');
      await take(() => deleteTag(tag), response);
      await load();
      expect(collections.tagsCollection.has(tag)).toBe(false);
      expect(shown('tasks')).toMatchObject({ primaryTagId });
    });

    it('show under a change that another tab had queued without them', async () => {
      offline();
      change('tasks', { priority: 1 });
      await vi.waitFor(() => expect(queued()).toHaveLength(1));
      mocks.follows = true;
      await load();
      accept();
      change('tasks', { title: 'Bake bread' });
      await vi.waitFor(() => expect(kept()).toHaveLength(1));
      offline();
      mocks.follows = false;
      await load();
      expect(shown('tasks')).toMatchObject({ title: 'Bake bread', priority: 1 });
      // The next page may find the title saved, and only the other left.
      const [stored] = queued().map((key) => JSON.parse(mocks.stored.get(key) ?? ''));
      expect(stored.mutations[0].modified).toMatchObject({ title: 'Bake bread', priority: 1 });
    });

    it('are what a row goes back to when a later change is refused', async () => {
      mocks.request
        .mockReset()
        .mockResolvedValueOnce({ txid: 9 })
        .mockRejectedValueOnce(await answer(409, { refused: true }))
        .mockRejectedValue(new TypeError('Failed to fetch'));
      change('projects', { name: 'Yard' });
      change('projects', { name: 'Refused' });
      change('projects', { color: 'blue' });
      await vi.advanceTimersByTimeAsync(40_000);
      expect(queued()).toHaveLength(1);
      expect(shown('projects')).toMatchObject({ name: 'Yard', color: 'blue' });
      await load();
      expect(shown('projects')).toMatchObject({ name: 'Yard', color: 'blue' });
    });

    describe('in a write of which the rest did not get through', () => {
      const { projects: garden, comments: note } = rows;
      /** Changes a comment and two projects. The server takes the first two and not the last. */
      async function halfTake(failure: Error) {
        mocks.device?.set('projects', {
          offset: '5_0',
          rows: [garden, { ...garden, id: other, name: 'Shed' }],
        });
        await load();
        await vi.waitFor(() => expect(shown('projects')).toBeDefined());
        mocks.request
          .mockReset()
          .mockResolvedValueOnce({ txid: 8 })
          .mockResolvedValueOnce({ txid: 9 })
          .mockRejectedValueOnce(failure)
          .mockRejectedValue(new TypeError('Failed to fetch'));
        const { commentsCollection, projectsCollection, write } = collections;
        const transaction = write(() => {
          commentsCollection.update(id, (draft) => {
            draft.body = edited as never;
          });
          projectsCollection.update(id, (draft) => {
            draft.name = 'Yard';
          });
          projectsCollection.update(other, (draft) => {
            draft.name = 'Barn';
          });
        });
        transaction.isPersisted.promise.catch(() => {});
        await vi.waitFor(() => expect(kept()).toHaveLength(1));
        return transaction;
      }
      it('leave nothing behind that the server found no need for along with them', async () => {
        const { tagsCollection, tasksCollection, projectsCollection, write } = collections;
        mocks.request
          .mockReset()
          .mockResolvedValueOnce({ txid: 9, tasksTxid: null })
          .mockRejectedValue(new TypeError('Failed to fetch'));
        write(() => {
          tagsCollection.delete(tag);
          tasksCollection.update(id, (draft) => {
            draft.primaryTagId = null;
          });
          projectsCollection.update(id, (draft) => {
            draft.name = 'Yard';
          });
        }).isPersisted.promise.catch(() => {});
        await vi.waitFor(() => expect(kept()).toHaveLength(1));
        const [stored] = queued().map((key) => JSON.parse(mocks.stored.get(key) ?? ''));
        // The task would be sent by itself.
        expect(stored.mutations).toMatchObject([{ changes: { name: 'Yard' } }]);
      });

      it('stay on the page when the server had them from a try whose answer was lost', async () => {
        const { projectsCollection, commentsCollection, write } = collections;
        mocks.request
          .mockReset()
          .mockRejectedValueOnce(new TypeError('Failed to fetch'))
          .mockResolvedValueOnce({ txid: null })
          .mockRejectedValue(new TypeError('Failed to fetch'));
        write(() => {
          commentsCollection.update(id, (draft) => {
            draft.body = edited as never;
          });
          projectsCollection.update(id, (draft) => {
            draft.name = 'Yard';
          });
        }).isPersisted.promise.catch(() => {});
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(3), { timeout: 5000 });
        await vi.advanceTimersByTimeAsync(100);
        expect(shown('comments')).toMatchObject({ body: edited });
        expect(shown('projects')).toMatchObject({ name: 'Yard' });
      });

      const names = () => [id, other].map((key) => collections.projectsCollection.get(key)?.name);

      it('are not sent again with the rest', async () => {
        const { id: write } = await halfTake(new TypeError('Failed to fetch'));
        expect(note.body).not.toEqual(edited);
        expect(shown('comments')).toMatchObject({ body: edited });
        expect(names()).toEqual(['Yard', 'Barn']);
        // Nothing would tell the comments that the write is done, and their rows would wait for it.
        expect(collections.commentsCollection._state.transactions.has(write)).toBe(false);
        const [stored] = queued().map((key) => JSON.parse(mocks.stored.get(key) ?? ''));
        expect(stored.mutations).toHaveLength(1);

        await load();
        expect(shown('comments')).toMatchObject({ body: edited });
        expect(names()).toEqual(['Yard', 'Barn']);
        await vi.waitFor(() => expect(mocks.request).toHaveBeenCalledTimes(4));
        reconnect();
        await vi.waitFor(() => expect(queued()).toEqual([]), { timeout: 5000 });
        expect(requests()).toEqual([{ name: 'Barn' }]);
      });

      it('stay when the server refuses the rest', async () => {
        await halfTake(await answer(409, { refused: true }));
        await vi.waitFor(() => expect(queued()).toEqual([]));
        await vi.advanceTimersByTimeAsync(100);
        expect(shown('comments')).toMatchObject({ body: edited });
        expect(names()).toEqual(['Yard', 'Shed']);
        await load();
        expect(shown('comments')).toMatchObject({ body: edited });
        expect(names()).toEqual(['Yard', 'Shed']);
      });
    });

    it('are not written down once the account is signing out', async () => {
      let answer = (_: object) => {};
      mocks.request.mockReset().mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      change('comments', { body: edited });
      await vi.waitFor(() => expect(mocks.request).toHaveBeenCalled());
      localStorage.setItem('throw-account-removed:user-1', 'true');
      answer({ txid: 9 });
      await vi.waitFor(() => expect(mocks.stored.size).toBe(0));
      await vi.advanceTimersByTimeAsync(100);
      expect(kept()).toEqual([]);
    });
  });
});

import { API_PROTOCOL_VERSION } from '@throw/shared';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// A request that the server never answers, which the changes behind it wait for (ADR 0002). Only the
// server and the device's database are made up here.

const USER = 'user-1';
const MARK = `throw-account-removed:${USER}`;
const id = (last: string) => `0199a0a0-0000-7000-8000-00000000000${last}`;
const [TASK, OTHER, NEW, TAG, COMMENT, REACTION, RELATION, STATUS, PROJECT, WORKSPACE] = [
  ...'abcdef1234',
].map(id) as [string, string, string, string, string, string, string, string, string, string];
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  createOnlineDetector: null as typeof import('./localStore').createOnlineDetector | null,
}));

vi.mock('sonner', () => ({ toast: { error: mocks.toast } }));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./auth', () => ({
  getAuthToken: () => 'token',
  getSignedInUser: () => ({ id: USER }),
  getAccounts: () => [{ user: { id: USER } }],
  resolveSignedInUser: async () => ({ id: USER, name: 'Ada', email: 'ada@example.com' }),
  removedKey: (userId: string) => `throw-account-removed:${userId}`,
  pageAccountGone: () => false,
}));
vi.mock('./localStore', async (original) => ({
  ...(await original<typeof import('./localStore')>()),
  openLocalDatabase: async () => null,
  createOnlineDetector: () => mocks.createOnlineDetector?.(),
}));
vi.mock('./shapeFetch', () => {
  const shapeFetch = async (input: string | URL) => {
    const url = new URL(String(input));
    const rows = tables[url.pathname.split('/').at(-1) ?? ''];
    if (!rows || url.searchParams.get('offset') !== '-1') return new Promise<Response>(() => {});
    const messages = rows.map((value) => ({
      key: JSON.stringify(value.id ?? value.task_id),
      value,
      headers: { operation: 'insert' },
    }));
    return new Response(JSON.stringify([...messages, { headers: { control: 'up-to-date' } }]), {
      headers: { 'electric-handle': 'log', 'electric-offset': '1_0', 'electric-schema': schema },
    });
  };
  return {
    shapeFetch,
    attachmentsShapeFetch: shapeFetch,
    commentReactionsShapeFetch: shapeFetch,
    commentReadsShapeFetch: shapeFetch,
    githubLinksShapeFetch: shapeFetch,
    githubReleasesShapeFetch: shapeFetch,
    linkPreviewsShapeFetch: shapeFetch,
    notificationsShapeFetch: shapeFetch,
    projectIconsShapeFetch: shapeFetch,
    remindersShapeFetch: shapeFetch,
  };
});

const schema = JSON.stringify({
  priority: { type: 'int2' },
  size: { type: 'int2' },
  number: { type: 'int4' },
  event_count: { type: 'int4' },
  body: { type: 'jsonb' },
  kinds: { type: 'jsonb' },
  latest_actor: { type: 'jsonb' },
  latest_summary: { type: 'jsonb' },
  is_default: { type: 'bool' },
  has_mention: { type: 'bool' },
  ...Object.fromEntries(
    ['created_at', 'edited_at', 'deleted_at', 'closed_at', 'read_at', 'last_event_at'].map(
      (name) => [name, { type: 'timestamptz' }],
    ),
  ),
});
const paragraph = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];
const AT = '2026-01-01 00:00:00+00';
const scope = { workspace_id: WORKSPACE, project_id: PROJECT };
const task = {
  ...scope,
  number: '1',
  title: 'old',
  description: null,
  description_version: null,
  status_id: STATUS,
  priority: '3',
  size: null,
  position: 'a0',
  primary_tag_id: null,
  parent_id: null,
  closed_at: null,
  deleted_at: null,
  created_at: AT,
};
const of = { ...scope, task_id: TASK, user_id: USER, via_token_name: null, via_agent_id: null };
const tables: Record<string, { id?: string; task_id?: string }[]> = {
  workspaces: [{ id: WORKSPACE, ...{ name: 'Home', position: 'a0', instructions: '' } }],
  tasks: [TASK, OTHER].map((each) => ({ id: each, ...task })),
  tags: [{ id: TAG, ...scope, ...{ name: 'Ideas', parent_id: null, icon: null, color: null } }],
  comments: [
    {
      id: COMMENT,
      ...of,
      ...{
        reply_to_id: null,
        body: JSON.stringify(paragraph('old')),
        created_at: AT,
        edited_at: null,
      },
    },
  ],
  'comment-reactions': [
    { id: REACTION, ...of, ...{ comment_id: COMMENT, emoji: '👍', created_at: AT } },
  ],
  'task-relations': [
    {
      id: RELATION,
      ...{ workspace_id: WORKSPACE, source_task_id: TASK, target_task_id: OTHER },
      ...{ kind: 'blocks', created_at: AT },
    },
  ],
  notifications: [
    {
      ...of,
      ...{ last_event_at: AT, read_at: null, event_count: '1', kinds: '["comment"]' },
      ...{
        has_mention: 'false',
        latest_kind: 'comment',
        latest_actor: '{"kind":"github"}',
        latest_summary: '{"taskKey":"HOM-1","title":"old"}',
      },
    },
  ],
};

type Sent = { name: string; body: string; signal: AbortSignal | null | undefined };
type Answer = (sent: Sent) => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const done: Answer = async () => json({ txid: null, refused: [] });
/** As a server that vanished: only the browser can end it. */
const silence: Answer = ({ signal }) =>
  new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
const forbidden: Answer = async () => new Response('<h1>Forbidden</h1>', { status: 403 });

let collections: typeof import('./collections');
let compatibility: typeof import('./compatibility');
let status: typeof import('./syncStatus');
let isAway = false;
let isTaken = false;
let sent: Sent[] = [];
/** What the next changes are answered with, and those after them with `done`. */
let answers: Answer[] = [];
let closePage = () => {};

const names = () => sent.map(({ name }) => name);
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const table = () =>
  compatibility.compatibleShapeFetch('https://throw.example/api/shapes/tags').catch(() => {});
const check = () => compatibility.checkCompatibility(true).catch(() => {});

/** The time passes while the server gives the tables' rows, as it does about every 20 seconds. */
async function syncFor(ms: number) {
  for (let left = ms; left > 0; left -= 10 * SECOND) {
    await pass(Math.min(left, 10 * SECOND));
    await table();
  }
}

/** The server goes away, and is back after `ms`. */
async function goAwayFor(ms: number) {
  isAway = true;
  await table();
  await check();
  await pass(ms);
  isAway = false;
  await check();
}

/** Makes the changes one after the other, as they would be on the page. */
async function make(...changes: (() => void)[]) {
  for (const change of changes) {
    collections.write(change).isPersisted.promise.catch(() => {});
    await pass(1);
  }
  await pass(100);
}

const edit = (taskId: string, title: string) => () => {
  collections.tasksCollection.update(taskId, (draft) => {
    draft.title = title;
  });
};
const changeId = (index: number) =>
  z.object({ changeId: z.string() }).parse(JSON.parse(sent[index]?.body ?? '')).changeId;

/** Another tab marks the account, or takes the mark away. */
function setMark(mark: string | null) {
  if (mark === null) localStorage.removeItem(MARK);
  else localStorage.setItem(MARK, mark);
  window.dispatchEvent(new StorageEvent('storage', { key: MARK, storageArea: localStorage }));
}

async function open() {
  closePage();
  vi.resetModules();
  const store = await vi.importActual<typeof import('./localStore')>('./localStore');
  mocks.createOnlineDetector = () => {
    const detector = store.createOnlineDetector();
    closePage = () => {
      detector.isOnline = () => false;
      detector.dispose();
    };
    return detector;
  };
  status = await import('./syncStatus');
  compatibility = await import('./compatibility');
  collections = await import('./collections');
  const has = [
    [collections.workspacesCollection, WORKSPACE],
    [collections.tasksCollection, OTHER],
    [collections.tagsCollection, TAG],
    [collections.commentsCollection, COMMENT],
    [collections.commentReactionsCollection, REACTION],
    [collections.taskRelationsCollection, RELATION],
    [collections.notificationsCollection, TASK],
  ] as const;
  for (const [collection] of has) collection.startSyncImmediate();
  await vi.waitFor(() => {
    for (const [collection, key] of has) expect(collection.has(key), collection.id).toBe(true);
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal('indexedDB', new IDBFactory());
  localStorage.clear();
  mocks.toast.mockReset();
  isAway = isTaken = false;
  sent = [];
  answers = [];
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    if (isAway) throw new TypeError('Failed to fetch');
    const path = new URL(input).pathname.replace('/api/', '');
    if (path === 'compatibility')
      return json({
        ...{ min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION },
        ...{ taskSize: true, commentReactions: true, commentReads: true, notifications: true },
        ...{ reminders: true, attachmentSync: true },
      });
    if (path.startsWith('shapes/'))
      return new Response('[]', { headers: { 'electric-handle': 'log' } });
    const each = {
      name: `${init?.method} ${path}`,
      body: String(init?.body),
      signal: init?.signal,
    };
    sent.push(each);
    return (answers.shift() ?? done)(each);
  });
  type Lock = (lock: object | null) => unknown;
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: { ifAvailable?: boolean } | Lock, run?: Lock) => {
        const callback = run ?? (options as Lock);
        if (name !== `throw-outbox-${USER}` || !isTaken) return Promise.resolve(callback({}));
        if ((options as { ifAvailable?: boolean }).ifAvailable)
          return Promise.resolve(callback(null));
        return new Promise(() => {});
      },
      query: async () => ({ held: [] }),
    },
  });
  await open();
});
afterEach(() => {
  closePage();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'locks');
});

const first = `PATCH tasks/${TASK}`;
const next = `PATCH tasks/${OTHER}`;

describe('a change to a task that the server never answers', { timeout: 20_000 }, () => {
  it('is sent again, and then the ones after it, once the server is back', async () => {
    answers = [silence];
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    expect(names()).toEqual([first]);
    await table();
    await pass(4 * SECOND);
    // Its answer may be on its way too.
    expect(names()).toEqual([first]);
    await pass(2 * SECOND);
    expect(names()).toEqual([first, first, next]);
    // By which the server ignores the first copy should it arrive after all.
    expect(sent[1]?.body).toBe(sent[0]?.body);
    expect(changeId(1) < changeId(2)).toBe(true);
    expect(status.getSyncStatus()).toMatchObject({ pending: 0, offline: false, blocked: null });
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('is sent again once, however often the connection came back meanwhile', async () => {
    answers = [silence];
    await make(edit(TASK, 'new'));
    for (let time = 0; time < 5; time += 1) {
      window.dispatchEvent(new Event('online'));
      await goAwayFor(10 * SECOND);
    }
    await syncFor(MINUTE);
    expect(names()).toEqual([first, first]);
  });

  it('is sent again once only its answer is lost halfway', async () => {
    // Node's own, as jsdom has no `ReadableStream`, and its `Response` refuses the bytes of jsdom's.
    const { ReadableStream } = await import('node:stream/web');
    const half = await new Response('{"txid":').bytes();
    answers = [
      async ({ signal }) =>
        new Response(
          new ReadableStream({
            start: (controller) => {
              controller.enqueue(half);
              signal?.addEventListener('abort', () => controller.error(signal.reason));
            },
          }),
        ),
    ];
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    expect(names()).toEqual([first]);
    await syncFor(20 * SECOND);
    expect(names()).toEqual([first, first, next]);
  });

  it('is so after two minutes if nobody noticed that the server was away', async () => {
    answers = [silence];
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    await syncFor(110 * SECOND);
    expect(names()).toEqual([first]);
    // Nothing failed, so nothing says that the device is offline or the change refused.
    expect(status.getSyncStatus()).toMatchObject({ pending: 2, offline: false, blocked: null });
    await syncFor(30 * SECOND);
    expect(names()).toEqual([first, first, next]);
  });

  it('is left alone while the server is away, or answers no more than the check', async () => {
    answers = [silence];
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    isAway = true;
    for (let minute = 0; minute < 10; minute += 1) {
      await table();
      await pass(MINUTE);
    }
    isAway = false;
    for (let minute = 0; minute < 10; minute += 1) {
      await check();
      await pass(MINUTE);
    }
    expect(names()).toEqual([first]);
  });

  it('has more time the larger its text is', async () => {
    answers = [silence];
    await make(() => {
      collections.tasksCollection.update(TASK, (draft) => {
        draft.description = paragraph('x'.repeat(1_000_000));
        draft.descriptionVersion = NEW;
      });
    });
    await goAwayFor(10 * SECOND);
    await syncFor(145 * SECOND);
    expect(names()).toEqual([first]);
    await syncFor(30 * SECOND);
    expect(names()).toEqual([first, first]);
  });

  it('has twice as long each time, so a slow one gets through', async () => {
    const slow: Answer = (each) =>
      Promise.race([
        silence(each),
        new Promise<Response>((resolve) => {
          setTimeout(() => resolve(json({ txid: null, refused: [] })), 200 * SECOND);
        }),
      ]);
    answers = [slow, slow];
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first, first, next]);
  });

  it('holds up the ones behind it for some 16 minutes at most, however often it was lost', async () => {
    answers = Array.from({ length: 6 }, () => silence);
    await make(edit(TASK, 'new'), edit(OTHER, 'other'));
    // Two, four, eight and then sixteen minutes, and a little each time.
    await syncFor(31 * MINUTE);
    expect(names()).toHaveLength(5);
    await syncFor(17 * MINUTE);
    expect(names()).toHaveLength(6);
  });

  it('is neither blocked nor discarded, though a proxy refused it before', async () => {
    answers = [forbidden, silence];
    await make(edit(TASK, 'new'));
    expect(status.getSyncStatus().blocked).not.toBeNull();
    await pass(3 * SECOND);
    expect(names()).toEqual([first, first]);
    answers = [silence];
    await syncFor(130 * SECOND);
    expect(names()).toEqual([first, first, first]);
    expect(status.getSyncStatus()).toMatchObject({ pending: 1, blocked: null });
    expect(collections.tasksCollection.get(TASK)?.title).toBe('new');
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it('is waited for once it is discarded, or it could come back after that', async () => {
    answers = [forbidden, silence];
    await make(edit(TASK, 'new'));
    const { blocked } = status.getSyncStatus();
    await pass(3 * SECOND);
    expect(names()).toEqual([first, first]);
    let result = '';
    void collections.discardBlockedWrite(blocked?.id ?? '').then((is) => {
      result = is;
    });
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first, first]);
    expect(result).toBe('');
  });

  it.each([
    ['signing out', 'true'],
    ['having its changes counted', 'counting'],
  ])('is left alone while the account is %s, and sent again if it stays', async (_, mark) => {
    answers = [silence];
    await make(edit(TASK, 'new'));
    setMark(mark);
    await syncFor(3 * MINUTE);
    expect(names()).toEqual([first]);
    expect(sent[0]?.signal?.aborted).toBe(false);
    setMark(null);
    await syncFor(20 * SECOND);
    expect(names()).toEqual([first, first]);
  });

  it('is waited for in a tab without the outbox, which could not send it again', async () => {
    isTaken = true;
    await open();
    expect(status.getSyncStatus().sharedTab).toBe(true);
    answers = [silence];
    await make(edit(TASK, 'new'));
    await goAwayFor(MINUTE);
    await syncFor(10 * MINUTE);
    expect(names()).toEqual([first]);
    expect(mocks.toast).not.toHaveBeenCalled();
  });
});

type Case = [string, () => void, string];

/** The changes whose late copy changes nothing (`replays.integration.test.ts`). */
const given: Case[] = [
  [
    'a move',
    () =>
      void collections.tasksCollection.update(TASK, (draft) => {
        draft.position = 'a5';
      }),
    first,
  ],
  [
    'a tag on a task',
    () =>
      void collections.taskTagsCollection.insert({
        ...{ taskId: TASK, tagId: TAG, workspaceId: WORKSPACE, projectId: PROJECT },
      }),
    first,
  ],
  ['a deleted tag', () => void collections.tagsCollection.delete(TAG), `DELETE tags/${TAG}`],
  [
    'a deleted comment',
    () => void collections.commentsCollection.delete(COMMENT),
    `DELETE comments/${COMMENT}`,
  ],
  [
    'a reaction that is taken off',
    () => void collections.commentReactionsCollection.delete(REACTION),
    `DELETE comment-reactions/${REACTION}`,
  ],
  [
    'a deleted relation',
    () => void collections.taskRelationsCollection.delete(RELATION),
    `DELETE task-relations/${RELATION}`,
  ],
  [
    'a deleted workspace',
    () => void collections.workspacesCollection.delete(WORKSPACE),
    `DELETE workspaces/${WORKSPACE}`,
  ],
  [
    'comments that were read',
    () =>
      void collections.commentReadsCollection.insert({
        ...{ taskId: TASK, workspaceId: WORKSPACE, userId: USER },
        readAt: '2026-01-01T00:00:00.000Z',
      }),
    'POST comment-reads',
  ],
  [
    'a notification that was read',
    () =>
      void collections.notificationsCollection.update(TASK, (draft) => {
        draft.readAt = draft.lastEventAt;
      }),
    'POST notifications/read',
  ],
];

/** Those of which one would undo a newer change. */
const awaited: Case[] = [
  [
    'a new task',
    () => {
      const { id: _, ...row } = collections.tasksCollection.get(TASK)!;
      collections.tasksCollection.insert({ ...row, id: NEW });
    },
    'POST tasks',
  ],
  [
    'a task deleted for good',
    () => void collections.tasksCollection.delete(TASK),
    `DELETE tasks/${TASK}`,
  ],
  [
    'an edited comment',
    () =>
      void collections.commentsCollection.update(COMMENT, (draft) => {
        Object.assign(draft, { body: paragraph('new') });
      }),
    `PATCH comments/${COMMENT}`,
  ],
  [
    'a new comment',
    () => {
      const { id: _, ...row } = collections.commentsCollection.get(COMMENT)!;
      collections.commentsCollection.insert({ ...row, id: NEW });
    },
    'POST comments',
  ],
  [
    'a new reaction',
    () => {
      const { id: _, ...row } = collections.commentReactionsCollection.get(REACTION)!;
      collections.commentReactionsCollection.insert({ ...row, id: NEW, emoji: '🎉' });
    },
    'POST comment-reactions',
  ],
  [
    'a new relation',
    () => {
      const { id: _, ...row } = collections.taskRelationsCollection.get(RELATION)!;
      collections.taskRelationsCollection.insert({ ...row, id: NEW, kind: 'relates_to' });
    },
    'POST task-relations',
  ],
  [
    'a new tag',
    () => {
      const { id: _, ...row } = collections.tagsCollection.get(TAG)!;
      collections.tagsCollection.insert({ ...row, id: NEW, name: 'Later' });
    },
    'POST tags',
  ],
  [
    'an edited tag',
    () =>
      void collections.tagsCollection.update(TAG, (draft) => {
        draft.name = 'Later';
      }),
    `PATCH tags/${TAG}`,
  ],
  [
    'an edited workspace',
    () =>
      void collections.workspacesCollection.update(WORKSPACE, (draft) => {
        draft.name = 'Work';
      }),
    `PATCH workspaces/${WORKSPACE}`,
  ],
  [
    'a new workspace',
    () => void collections.workspacesCollection.insert({ id: NEW, name: 'Garden', position: 'a1' }),
    'POST workspaces',
  ],
];

describe('any other change that the server never answers', { timeout: 20_000 }, () => {
  it.each(given)('is given up too: %s', async (_, change, name) => {
    answers = [silence];
    await make(change, edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    await syncFor(20 * SECOND);
    expect(names()).toEqual([name, name, next]);
    expect(sent[1]?.body).toBe(sent[0]?.body);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each(awaited)('is waited for: %s', async (_, change, name) => {
    answers = [silence];
    await make(change, edit(OTHER, 'other'));
    await goAwayFor(MINUTE);
    await syncFor(20 * MINUTE);
    expect(names()).toEqual([name]);
    expect(sent[0]?.signal).toBeFalsy();
  });

  it('is sent again without what the server has of the same write', async () => {
    answers = [async () => json({ txid: 7 }), silence];
    await make(
      () => {
        collections.tagsCollection.delete(TAG);
        collections.commentsCollection.delete(COMMENT);
      },
      edit(OTHER, 'other'),
    );
    await goAwayFor(MINUTE);
    await syncFor(20 * SECOND);
    const [tag, comment] = [`DELETE tags/${TAG}`, `DELETE comments/${COMMENT}`];
    expect(names()).toEqual([tag, comment, comment, next]);
  });

  it('has no more time for how often another request of the same write was lost', async () => {
    answers = [silence, silence, async () => json({ txid: 7 }), silence];
    await make(
      () => {
        collections.tagsCollection.delete(TAG);
        collections.commentsCollection.delete(COMMENT);
      },
      edit(OTHER, 'other'),
    );
    // Two minutes, four, and then two for the other one.
    await syncFor(9 * MINUTE);
    const [tag, comment] = [`DELETE tags/${TAG}`, `DELETE comments/${COMMENT}`];
    expect(names()).toEqual([tag, tag, tag, comment, comment, next]);
  });
});

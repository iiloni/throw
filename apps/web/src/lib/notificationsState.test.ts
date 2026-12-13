import type { PendingMutation, Transaction } from '@tanstack/react-db';
import { act, renderHook } from '@testing-library/react';
import type { CommentRead, Project, Task, TaskNotification } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// As in `commentReads.test.ts`: real collections in memory, and writes that are never sent.
const fake = vi.hoisted(() => ({
  written: [] as { transaction: Transaction; options: unknown }[],
  supported: true,
  commentReads: true,
  coupled: false,
  markRead: vi.fn(async () => ({ txid: null })),
}));
vi.mock('./api', () => ({ api: { markNotificationsRead: fake.markRead } }));
vi.mock('./collections', async () => {
  const { createCollection, createTransaction, localOnlyCollectionOptions } = await import(
    '@tanstack/react-db'
  );
  const notificationsCollection = createCollection(
    localOnlyCollectionOptions<TaskNotification, string>({
      id: 'notifications',
      getKey: (row) => row.taskId,
    }),
  );
  return {
    signedInUserId: 'me',
    notificationsCollection,
    commentReadsCollection: createCollection(
      localOnlyCollectionOptions<CommentRead, string>({
        id: 'comment-reads',
        getKey: (row) => row.taskId,
      }),
    ),
    useNotifications: () => [...notificationsCollection.values()],
    useTaskNotification: (taskId: string) => notificationsCollection.get(taskId),
    useTasks: () => ({ tasks: [], isLoading: false }),
    useProjects: () => ({ projects: [], isLoading: false }),
    write(mutate: () => void, options?: unknown) {
      const transaction = createTransaction({ autoCommit: false, mutationFn: async () => {} });
      transaction.mutate(mutate);
      fake.written.push({ transaction, options });
      return transaction;
    },
  };
});
vi.mock('./compatibility', () => ({
  notificationsSupported: () => fake.supported,
  useNotificationsSupport: () => fake.supported,
  commentReadsSupported: () => fake.commentReads,
}));
vi.mock('./notificationSettings', () => ({
  currentNotificationSettings: () => ({ markCommentsReadOnNotificationRead: fake.coupled }),
}));
vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));

const { commentReadsCollection, notificationsCollection } = await import('./collections');
const state = await import('./notificationsState');
const { commentsSeenKey, readCommentsSeen } = await import('./commentsSeen');
const { updateSyncStatus } = await import('./syncStatus');

const id = (n: number) => `0199a0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const [W1, W2, P1, P2] = [id(101), id(102), id(201), id(202)];
const [A, B, C, D] = [id(1), id(2), id(3), id(4)];
const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, '0')}:00:00.000Z`;

function notification(
  taskId: string,
  {
    workspaceId = W1,
    projectId = P1,
    lastEventAt = at(10),
    readAt = null,
  }: Partial<Pick<TaskNotification, 'workspaceId' | 'projectId' | 'lastEventAt' | 'readAt'>> = {},
): TaskNotification {
  return {
    userId: 'me',
    taskId,
    workspaceId,
    projectId,
    lastEventAt,
    readAt,
    eventCount: 1,
    kinds: ['comment'],
    hasMention: false,
    latestKind: 'comment',
    latestActor: { kind: 'github' },
    latestSummary: { taskKey: 'THR-1', title: 'A task' },
  };
}

function seed(...rows: TaskNotification[]) {
  for (const row of rows) notificationsCollection.insert(row);
}

/** This device's own comment record, begun before the activity in these tests. */
function startSeenRecord() {
  localStorage.setItem(
    commentsSeenKey('me')!,
    JSON.stringify({ since: Date.parse('2026-11-01T00:00:00.000Z'), tasks: {} }),
  );
}

const mutations = () =>
  fake.written.flatMap(
    ({ transaction }) => transaction.mutations as unknown as PendingMutation<{ taskId: string }>[],
  );

beforeEach(() => {
  fake.written.length = 0;
  fake.supported = true;
  fake.commentReads = true;
  fake.coupled = false;
  fake.markRead.mockClear();
  localStorage.clear();
  updateSyncStatus({ offline: false, sharedTab: false, signedOut: false });
});
afterEach(() => {
  for (const { transaction } of fake.written)
    if (transaction.state === 'pending') transaction.rollback();
  for (const key of [...notificationsCollection.keys()]) notificationsCollection.delete(key);
  for (const key of [...commentReadsCollection.keys()]) commentReadsCollection.delete(key);
});

describe('the unread rule', () => {
  it('is unread until read through its latest event, to the millisecond', () => {
    expect(state.isUnread({ lastEventAt: at(10), readAt: null })).toBe(true);
    expect(state.isUnread({ lastEventAt: at(10), readAt: at(10) })).toBe(false);
    expect(state.isUnread({ lastEventAt: at(10), readAt: at(11) })).toBe(false);
    expect(
      state.isUnread({
        lastEventAt: '2026-12-01T10:00:00.001Z',
        readAt: '2026-12-01T10:00:00.000Z',
      }),
    ).toBe(true);
  });

  it('compares instants, not how they are written', () => {
    expect(state.isUnread({ lastEventAt: '2026-12-01T12:00:00.000+02:00', readAt: at(10) })).toBe(
      false,
    );
  });
});

describe('selecting notifications', () => {
  const rows = [
    notification(A, { lastEventAt: at(9) }),
    notification(B, { lastEventAt: at(11), projectId: P2 }),
    notification(C, { lastEventAt: at(10), readAt: at(10) }),
    notification(D, { workspaceId: W2, projectId: id(203) }),
  ];

  it('lists a workspace’s or a project’s unread ones, the latest first', () => {
    expect(state.unreadIn(rows, { workspaceId: W1 }).map((row) => row.taskId)).toEqual([B, A]);
    expect(
      state.unreadIn(rows, { workspaceId: W1, projectId: P1 }).map((row) => row.taskId),
    ).toEqual([A]);
  });

  it('counts unread tasks in all, by workspace and by project', () => {
    const counts = state.unreadCounts(rows);
    expect(counts.total).toBe(3);
    expect(Object.fromEntries(counts.byWorkspace)).toEqual({ [W1]: 2, [W2]: 1 });
    expect(Object.fromEntries(counts.byProject)).toEqual({ [P1]: 1, [P2]: 1, [id(203)]: 1 });
  });

  it('leaves out tasks in the trash, under a trashed parent or in a trashed project', () => {
    const live = { deletedAt: null, parentId: null };
    const tasks = new Map<string, Pick<Task, 'deletedAt' | 'parentId'>>([
      [A, { deletedAt: at(1), parentId: null }],
      [B, { deletedAt: null, parentId: id(5) }],
      [id(5), { deletedAt: at(1), parentId: null }],
      [C, live],
      [D, live],
    ]);
    const projects = new Map<string, Pick<Project, 'deletedAt'>>([[id(203), { deletedAt: null }]]);
    expect(state.visibleNotifications(rows, tasks, projects).map((row) => row.taskId)).toEqual([
      C,
      D,
    ]);
    projects.set(id(203), { deletedAt: at(1) });
    expect(state.visibleNotifications(rows, tasks, projects).map((row) => row.taskId)).toEqual([C]);
  });

  it('keeps a task this device has not received yet, unless its project is trashed', () => {
    const projects = new Map([[P2, { deletedAt: at(1) }]]);
    expect(state.visibleNotifications(rows, new Map(), projects).map((row) => row.taskId)).toEqual([
      A,
      C,
      D,
    ]);
  });
});

describe('marking one task read', () => {
  it('reads it through its latest event at once, through the outbox and quietly if asked', () => {
    seed(notification(A, { lastEventAt: '2026-12-01T10:00:00.123Z' }));
    state.markNotificationRead(A, undefined, { quiet: true });
    expect(notificationsCollection.get(A)?.readAt).toBe('2026-12-01T10:00:00.123Z');
    expect(state.isUnread(notificationsCollection.get(A)!)).toBe(false);
    expect(fake.written).toHaveLength(1);
    expect(fake.written[0]?.options).toEqual({ quiet: true });
    expect(mutations().map((mutation) => [mutation.type, mutation.key])).toEqual([['update', A]]);
  });

  it('reads through a given time, leaving a later event unread', () => {
    seed(notification(A, { lastEventAt: at(12) }));
    state.markNotificationRead(A, new Date(at(11)));
    expect(notificationsCollection.get(A)?.readAt).toBe(at(11));
    expect(state.isUnread(notificationsCollection.get(A)!)).toBe(true);
  });

  it('only moves forward, and writes nothing for a missing row or an older server', () => {
    seed(notification(A, { readAt: at(10) }));
    state.markNotificationRead(A);
    state.markNotificationRead(A, at(9));
    state.markNotificationRead(B);
    fake.supported = false;
    seed(notification(C));
    state.markNotificationRead(C);
    expect(fake.written).toHaveLength(0);
  });

  it('leaves comment reads alone by default', () => {
    seed(notification(A));
    state.markNotificationRead(A);
    expect(commentReadsCollection.size).toBe(0);
    expect(readCommentsSeen(commentsSeenKey('me')!)).toBeNull();
    expect(mutations()).toHaveLength(1);
  });

  it('reads comments too, here and in the synced record, when the user chose that', () => {
    fake.coupled = true;
    startSeenRecord();
    seed(notification(A, { lastEventAt: at(10) }), notification(B, { lastEventAt: at(12) }));
    commentReadsCollection.insert({ taskId: B, userId: 'me', workspaceId: W1, readAt: at(11) });
    state.markNotificationRead(A);
    state.markNotificationRead(B);
    expect(commentReadsCollection.get(A)).toMatchObject({ workspaceId: W1, readAt: at(10) });
    expect(commentReadsCollection.get(B)?.readAt).toBe(at(12));
    expect(readCommentsSeen(commentsSeenKey('me')!)?.tasks).toMatchObject({
      [A]: Date.parse(at(10)),
      [B]: Date.parse(at(12)),
    });
    // Each write carries its comment reads beside the notification it reads.
    expect(
      fake.written.map(({ transaction }) =>
        transaction.mutations.map((mutation) => mutation.collection.id),
      ),
    ).toEqual([
      ['notifications', 'comment-reads'],
      ['notifications', 'comment-reads'],
    ]);
  });

  it('keeps comment reads on this device only against a server without them', () => {
    fake.coupled = true;
    fake.commentReads = false;
    startSeenRecord();
    seed(notification(A));
    state.markNotificationRead(A);
    expect(commentReadsCollection.size).toBe(0);
    expect(readCommentsSeen(commentsSeenKey('me')!)?.tasks[A]).toBe(Date.parse(at(10)));
  });
});

describe('catching up', () => {
  beforeEach(() => {
    seed(
      notification(A, { lastEventAt: at(9) }),
      notification(B, { lastEventAt: at(11), projectId: P2 }),
      notification(C, { lastEventAt: at(8), readAt: at(8) }),
      notification(D, { workspaceId: W2, projectId: id(203), lastEventAt: at(12) }),
    );
  });

  it('reads a workspace’s unread tasks through their own events, sent as one cutoff', () => {
    state.markAllNotificationsRead(W1);
    expect(notificationsCollection.get(A)?.readAt).toBe(at(9));
    expect(notificationsCollection.get(B)?.readAt).toBe(at(11));
    expect(notificationsCollection.get(D)?.readAt).toBeNull();
    expect(mutations().map((mutation) => mutation.key)).toEqual([A, B]);
    expect(fake.written[0]?.options).toEqual({
      quiet: false,
      // The newest event the device has received anywhere, a time on the server's clock.
      notificationCatchUp: { workspaceId: W1, before: at(12) },
    });
  });

  it('narrows to one project', () => {
    state.markAllNotificationsRead(W1, P2);
    expect(mutations().map((mutation) => mutation.key)).toEqual([B]);
    expect(fake.written[0]?.options).toMatchObject({
      notificationCatchUp: { workspaceId: W1, projectId: P2 },
    });
  });

  it('stops at a cutoff, leaving later activity unread', () => {
    state.markAllNotificationsRead(W1, undefined, at(10));
    expect(mutations().map((mutation) => mutation.key)).toEqual([A]);
    expect(fake.written[0]?.options).toMatchObject({
      notificationCatchUp: { workspaceId: W1, before: at(10) },
    });
  });

  it.each([
    ['behind', at(5)],
    ['ahead', '2026-12-02T10:00:00.000Z'],
  ])('never takes the cutoff from a device clock running %s', (_, now) => {
    vi.useFakeTimers({ now: Date.parse(now), toFake: ['Date'] });
    state.markAllNotificationsRead(W1);
    vi.useRealTimers();
    expect(fake.written[0]?.options).toMatchObject({
      notificationCatchUp: { workspaceId: W1, before: at(12) },
    });
  });

  it('sends the cutoff straight away when nothing here is unread, for rows on their way', () => {
    state.markAllNotificationsRead(W1, P1, at(8));
    expect(fake.written).toHaveLength(0);
    expect(fake.markRead).toHaveBeenCalledWith({
      workspaceId: W1,
      projectId: P1,
      before: at(8),
    });
  });

  it('sends nothing offline, for an older server or before any activity arrived', () => {
    updateSyncStatus({ offline: true });
    state.markAllNotificationsRead(id(999));
    updateSyncStatus({ offline: false });
    fake.supported = false;
    state.markAllNotificationsRead(W1);
    fake.supported = true;
    for (const key of [...notificationsCollection.keys()]) notificationsCollection.delete(key);
    state.markAllNotificationsRead(W1);
    expect(fake.written).toHaveLength(0);
    expect(fake.markRead).not.toHaveBeenCalled();
  });

  it('reads the caught-up tasks’ comments only when the user chose that', () => {
    state.markAllNotificationsRead(W1);
    expect(commentReadsCollection.size).toBe(0);
    for (const { transaction } of fake.written) transaction.rollback();
    fake.written.length = 0;
    fake.coupled = true;
    state.markAllNotificationsRead(W1);
    expect([...commentReadsCollection.values()].map((row) => [row.taskId, row.readAt])).toEqual([
      [A, at(9)],
      [B, at(11)],
    ]);
  });
});

describe('opening a task', () => {
  it('reads its notification, and again when more activity arrives while it is open', () => {
    seed(notification(A, { lastEventAt: at(10) }));
    const { rerender } = renderHook(() => state.useAutoClearNotification(A, true));
    expect(notificationsCollection.get(A)?.readAt).toBe(at(10));
    expect(fake.written[0]?.options).toEqual({ quiet: true });
    rerender();
    expect(fake.written).toHaveLength(1);
    act(() => {
      for (const { transaction } of fake.written) transaction.rollback();
      notificationsCollection.update(A, (draft) => {
        draft.readAt = at(10);
        draft.lastEventAt = at(12);
      });
    });
    rerender();
    expect(notificationsCollection.get(A)?.readAt).toBe(at(12));
    expect(fake.written).toHaveLength(2);
  });

  it('reads nothing for a task mounted under or leaving the open one', () => {
    seed(notification(A));
    const { rerender } = renderHook(({ open }) => state.useAutoClearNotification(A, open), {
      initialProps: { open: false },
    });
    expect(fake.written).toHaveLength(0);
    expect(state.isUnread(notificationsCollection.get(A)!)).toBe(true);
    rerender({ open: true });
    expect(fake.written).toHaveLength(1);
  });

  it('leaves comment reads alone by default', () => {
    seed(notification(A));
    renderHook(() => state.useAutoClearNotification(A, true));
    expect(commentReadsCollection.size).toBe(0);
  });

  it('waits while signed out, or offline in a tab without the outbox, or for a newer server', () => {
    seed(notification(A));
    updateSyncStatus({ signedOut: true });
    const { rerender } = renderHook(() => state.useAutoClearNotification(A, true));
    act(() => updateSyncStatus({ signedOut: false, offline: true, sharedTab: true }));
    rerender();
    fake.supported = false;
    act(() => updateSyncStatus({ offline: false, sharedTab: false }));
    rerender();
    expect(fake.written).toHaveLength(0);
    fake.supported = true;
    rerender();
    expect(fake.written).toHaveLength(1);
  });

  it('does nothing for a task without activity', () => {
    renderHook(() => state.useAutoClearNotification(B, true));
    expect(fake.written).toHaveLength(0);
  });
});

import { Capacitor } from '@capacitor/core';
import { snakeCamelMapper } from '@electric-sql/client';
import {
  type PersistedCollectionPersistence,
  type PersistedSyncWrappedOptions,
  persistedCollectionOptions,
} from '@tanstack/db-sqlite-persistence-core';
import { electricCollectionOptions } from '@tanstack/electric-db-collection';
import {
  NonRetriableError,
  type OfflineTransaction,
  OfflineTransactionAPI,
  startOfflineExecutor,
} from '@tanstack/offline-transactions';
import {
  type Collection,
  createCollection,
  eq,
  type PendingMutation,
  type Transaction,
  useLiveQuery,
} from '@tanstack/react-db';
import {
  type ActivityEntry,
  activityEntrySchema,
  type Comment,
  type CommentReaction,
  type CommentRead,
  commentReactionSchema,
  commentReadSchema,
  commentSchema,
  createStatusSchema,
  createWorkspaceSchema,
  type GithubRelease,
  githubReleaseSchema,
  type LinkPreview,
  linkPreviewKey,
  linkPreviewSchema,
  type Project,
  parseTimestamptz,
  projectIconSchema,
  projectSchema,
  type RefusedField,
  type Reminder,
  type ReminderAlarm,
  reminderAlarm,
  reminderSchema,
  type Status,
  type StoredProjectIcon,
  saveReminderSchema,
  statusSchema,
  type Tag,
  type TagWriteResponse,
  type Task,
  type TaskGithubLink,
  type TaskGithubRelease,
  type TaskNotification,
  type TaskRelation,
  type TaskTag,
  tagSchema,
  taskGithubLinkSchema,
  taskGithubReleaseSchema,
  taskNotificationSchema,
  taskRelationSchema,
  taskSchema,
  taskTagKey,
  taskTagSchema,
  updateTagSchema,
  updateWorkspaceSchema,
  workspaceSchema,
} from '@throw/shared';
import { useMemo, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { ApiError, api } from './api';
import { getAuthToken, removedKey, resolveSignedInUser } from './auth';
import { clearCommentDrafts } from './commentDrafts';
import { CompatibilityError } from './compatibility';
import { clearDescriptionDrafts, settleDescriptionDraft } from './descriptionDrafts';
import {
  createOnlineDetector,
  createOutboxStorage,
  deleteOutbox,
  openLocalDatabase,
} from './localStore';
import { orderQueuedWrites } from './orderQueuedWrites';
import { OutboxLeader } from './outboxLeader';
import { dropRefused, hideDeleted, rebaseWrite, refusedColumns } from './rebaseWrite';
import { reportRefusedChanges } from './refusedChanges';
import { getServerUrl } from './serverUrl';
import {
  commentReactionsShapeFetch,
  commentReadsShapeFetch,
  githubLinksShapeFetch,
  githubReleasesShapeFetch,
  linkPreviewsShapeFetch,
  notificationsShapeFetch,
  projectIconsShapeFetch,
  remindersShapeFetch,
  shapeFetch,
} from './shapeFetch';
import { ShapeLogs } from './shapeLog';
import { CRITICAL_COLLECTIONS, startupPhases } from './startupPhases';
import {
  noteLocalWrite,
  RESET_HOLD_MS,
  type Steady,
  steadyRows,
  useSteadyRows,
} from './steadyRows';
import {
  addPendingWrite,
  getPendingWriteIds,
  getSyncStatus,
  settlePendingWrite,
  updateSyncStatus,
} from './syncStatus';
import { taskTimeline } from './timeline';
import { writeRefusalMessage } from './writeRefusal';
import {
  changeIdFor,
  commentCreateRequest,
  commentReactionCreateRequest,
  commentUpdateRequest,
  type NotificationCatchUp,
  notificationReadsRequest,
  projectCreateRequest,
  projectUpdateRequest,
  statusUpdateRequest,
  tagCreateRequest,
  taskCreateFromWrite,
  taskRelationCreateRequest,
  taskUpdateRequest,
} from './writeRequests';

// Collections read from and write to the signed-in user's store on this device, so the app
// shows and edits its data without a connection (ADR 0002).
const user = await resolveSignedInUser();
const shapeLogs = new ShapeLogs();
const database = user
  ? await openLocalDatabase(user.id, (collectionId) => shapeLogs.of(collectionId).startOver())
  : null;
if (database) startupPhases.beginStartup();

/** Who this device's writes come from, as the server will record it. */
export const signedInUserId = user?.id ?? null;

/** Keeps nothing: without a database, collections live in memory. */
const memoryOnly: PersistedCollectionPersistence = {
  adapter: {
    loadSubset: async () => [],
    applyCommittedTx: async () => {},
    ensureIndex: async () => {},
  },
};

const trackLocalRows = database !== null && Capacitor.getPlatform() === 'android';

/** For cold start, wait for SQLite even if the device was already offline or the table is empty. */
export function useLocalRowsReady(...collections: string[]) {
  return useSyncExternalStore(
    startupPhases.subscribe,
    () => !trackLocalRows || startupPhases.isReady(collections),
  );
}

/**
 * Adds the database to a synced collection's options. The wrapper swaps in a `sync` that
 * serves rows from the database first and saves synced changes to it; the rest of the
 * options, and so the collection's types, stay as they were.
 *
 * Bump `schemaVersion` whenever the columns the collection's shape syncs change (in the
 * server's `routes/shapes.ts` or the shared schema). Devices then drop their copy of the
 * collection and sync it again, rather than reading rows of the old shape.
 */
function persisted<TOptions extends object>(options: TOptions, schemaVersion: number): TOptions {
  const id = (options as { id?: string }).id ?? '';
  const wrapped = persistedCollectionOptions({
    ...shapeLogs.follow(options as PersistedSyncWrappedOptions<object, string | number>),
    // Collections outside the critical set touch the device only once its rows are in.
    persistence: database
      ? startupPhases.persistenceFor(
          database.persistence,
          id,
          !(CRITICAL_COLLECTIONS as readonly string[]).includes(id),
        )
      : memoryOnly,
    schemaVersion,
  });
  // Eager persistence publishes its baseline in a commit, including for empty tables.
  // The collection's normal ready state also waits for Electric to catch up.
  const sync = database ? startupPhases.trackSync(wrapped.sync) : wrapped.sync;
  wrapped.sync = {
    ...sync,
    sync: shapeLogs.startingOver(id, (params) => {
      const running = sync.sync(params);
      return typeof running === 'object' ? running : { cleanup: running || undefined };
    }),
  };
  return wrapped as unknown as TOptions;
}

/** The stream of a collection, whose id is the name of its shape. */
const shapeOptions = (shape: string, fetch: typeof globalThis.fetch = shapeFetch) => ({
  url: `${getServerUrl()}/api/shapes/${shape}`,
  fetchClient: shapeLogs.fetchFor(shape, fetch),
  headers: { Authorization: () => `Bearer ${getAuthToken() ?? ''}` },
  columnMapper: snakeCamelMapper(),
  // Server times are kept as ISO strings, which compare in order (see `timestampSchema`).
  parser: { timestamptz: parseTimestamptz },
});

/**
 * Keeps a collection syncing whether or not anything on screen reads it, so its rows are on
 * the device before the user goes offline, and a write's hand-over (`awaitTxId`) always has a
 * stream to wait on.
 */
const alwaysSynced = { startSync: true, gcTime: 0 } as const;

/**
 * Collections outside a board's first paint: kept syncing like `alwaysSynced`, but started
 * once the critical collections have read the device (`startBackgroundCollections`).
 */
const syncedLater = { gcTime: 0 } as const;

/**
 * The workspaces the signed-in user belongs to, synced from Postgres through Electric.
 * Change them through `write`, never directly. Workspaces and projects start first, so a cold
 * start reads them from the device ahead of every other collection (THR-214).
 */
export const workspacesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'workspaces',
      schema: workspaceSchema,
      getKey: (workspace) => workspace.id,
      shapeOptions: shapeOptions('workspaces'),
    }),
    2,
  ),
);

/** The projects in those workspaces, those in the trash included. */
export const projectsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'projects',
      schema: projectSchema,
      getKey: (project) => project.id,
      shapeOptions: shapeOptions('projects'),
    }),
    3,
  ),
);

/**
 * Images uploaded as project icons (THR-189), synced whole so the rail shows them offline. The
 * server writes them; devices only read.
 */
export const projectIconsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'project-icons',
      schema: projectIconSchema,
      getKey: (icon) => icon.projectId,
      shapeOptions: shapeOptions('project-icons', projectIconsShapeFetch),
    }),
    1,
  ),
);

const emptyProjectIcons: StoredProjectIcon[] = [];
/** Every uploaded project icon in the user's workspaces. */
export function useProjectIconRows() {
  const { data = emptyProjectIcons } = useLiveQuery((q) =>
    q.from({ icon: projectIconsCollection }),
  );
  return useSteadyRows(data);
}

/** Waits for an icon upload, written straight through the API, to reach this device. */
export function awaitProjectIconTxid(txid: number) {
  return Promise.all(
    [projectsCollection, projectIconsCollection].map((collection) =>
      collection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false),
    ),
  );
}

/** The statuses of those projects. */
export const statusesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'statuses',
      schema: statusSchema,
      getKey: (status) => status.id,
      shapeOptions: shapeOptions('statuses'),
    }),
    2,
  ),
);

/** Every task and subtask in those projects, closed and trashed ones included. */
export const tasksCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'tasks',
      // Mutations validate the whole row, including rows synced from older servers.
      schema: taskSchema.extend({ size: taskSchema.shape.size.default(null) }),
      getKey: (task) => task.id,
      // Electric's int2 parser reads the nullable size column as a number.
      shapeOptions: shapeOptions('tasks'),
    }),
    3,
  ),
);

/** The complete tree and assignments are available before going offline. */
export const tagsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'tags',
      schema: tagSchema,
      getKey: (tag) => tag.id,
      shapeOptions: shapeOptions('tags'),
    }),
    2,
  ),
);
export const taskTagsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'task-tags',
      schema: taskTagSchema,
      getKey: taskTagKey,
      shapeOptions: shapeOptions('task-tags'),
    }),
    1,
  ),
);

export const taskGithubLinksCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'task-github-links',
      schema: taskGithubLinkSchema,
      getKey: (link) => link.id,
      shapeOptions: shapeOptions('task-github-links', githubLinksShapeFetch),
    }),
    1,
  ),
);
export const githubReleasesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'github-releases',
      schema: githubReleaseSchema,
      getKey: (link) => link.id,
      shapeOptions: shapeOptions('github-releases', githubReleasesShapeFetch),
    }),
    1,
  ),
);
export const taskGithubReleasesCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'task-github-releases',
      schema: taskGithubReleaseSchema,
      getKey: (link) => link.id,
      shapeOptions: shapeOptions('task-github-releases', githubReleasesShapeFetch),
    }),
    1,
  ),
);
const emptyReleases: GithubRelease[] = [];
/** Every GitHub release and tag in the user's workspaces, for the task pane and board filter. */
export function useGithubReleases() {
  const { data = emptyReleases, isLoading } = useLiveQuery((q) =>
    q.from({ release: githubReleasesCollection }),
  );
  return { releases: useSteadyRows(data), isLoading };
}
const emptyReleaseBindings: TaskGithubRelease[] = [];
/** Which tasks each release shipped. */
export function useTaskGithubReleases() {
  const { data = emptyReleaseBindings, isLoading } = useLiveQuery((q) =>
    q.from({ binding: taskGithubReleasesCollection }),
  );
  return { bindings: useSteadyRows(data), isLoading };
}
/** One task's release bindings, for its pane. */
export function useTaskGithubReleasesOf(taskId: string) {
  const { data = emptyReleaseBindings, isLoading } = useLiveQuery(
    (q) =>
      q
        .from({ binding: taskGithubReleasesCollection })
        .where(({ binding }) => eq(binding.taskId, taskId)),
    [taskId],
  );
  return { bindings: useSteadyRows(data), isLoading };
}
const emptyGithubLinks: TaskGithubLink[] = [];
export function useTaskGithubLinks() {
  const { data = emptyGithubLinks, isLoading } = useLiveQuery((q) =>
    q.from({ link: taskGithubLinksCollection }),
  );
  return { links: useSteadyRows(data), isLoading };
}
/** One task's pull request and issue links, for its pane. */
export function useTaskGithubLinksOf(taskId: string) {
  const { data = emptyGithubLinks, isLoading } = useLiveQuery(
    (q) => q.from({ link: taskGithubLinksCollection }).where(({ link }) => eq(link.taskId, taskId)),
    [taskId],
  );
  return { links: useSteadyRows(data), isLoading };
}
/**
 * Waits for a link write the server made to stream back. GitHub links are written straight
 * through the API rather than the outbox, so the pane shows the change once it is synced.
 */
export function awaitGithubLinksTxid(txid: number) {
  return taskGithubLinksCollection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false);
}

/** `awaitGithubLinksTxid` for the bindings of tasks to releases. */
export function awaitReleaseBindingsTxid(txid: number) {
  return taskGithubReleasesCollection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false);
}

/** Links between tasks, across the projects of a workspace. Always synced for board cards. */
export const taskRelationsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...alwaysSynced,
      id: 'task-relations',
      schema: taskRelationSchema,
      getKey: (relation) => relation.id,
      shapeOptions: shapeOptions('task-relations'),
    }),
    1,
  ),
);

/**
 * The tasks' activity log (ADR 0006). The server writes every entry; devices only read it, so
 * it is not writable. It always syncs because a task's timeline reads offline.
 */
export const activityCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'task_activity',
      schema: activityEntrySchema,
      getKey: (entry) => entry.id,
      shapeOptions: shapeOptions('task_activity'),
    }),
    3,
  ),
);

/** The comments on those tasks. */
export const commentsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'comments',
      schema: commentSchema,
      getKey: (comment) => comment.id,
      shapeOptions: shapeOptions('comments'),
    }),
    4,
  ),
);

/**
 * Emoji reactions on those comments. Always synced, so a task's comments show theirs offline,
 * and only from a server that has them (ADR 0003).
 */
export const commentReactionsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'comment-reactions',
      schema: commentReactionSchema,
      getKey: (reaction) => reaction.id,
      shapeOptions: shapeOptions('comment-reactions', commentReactionsShapeFetch),
    }),
    // 2: `via_agent_id` (THR-238).
    2,
  ),
);

/**
 * What the server found at the web links in the workspaces' tasks (ADR 0020). The server
 * writes them; devices only read. Started with the other background collections, so a cold
 * start never waits on them.
 */
export const linkPreviewsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'link-previews',
      schema: linkPreviewSchema,
      getKey: linkPreviewKey,
      shapeOptions: shapeOptions('link-previews', linkPreviewsShapeFetch),
    }),
    1,
  ),
);

/**
 * The signed-in user's own reminders (ADR 0021), keyed by task: the shape holds only their
 * rows, at most one per task. Only from a server that keeps them, and started with the other
 * background collections, so a cold start never waits on them.
 */
export const remindersCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'reminders',
      schema: reminderSchema,
      getKey: (reminder) => reminder.taskId,
      shapeOptions: {
        ...shapeOptions('reminders', remindersShapeFetch),
        // A snooze and a ring are instants, which the reminder arithmetic reads as dates.
        parser: { timestamptz: (value: string) => new Date(parseTimestamptz(value)) },
      },
    }),
    1,
  ),
);

/**
 * How far the signed-in user has read each task's comments, on any of their devices (THR-240),
 * keyed by task: the shape holds only their rows. Only from a server that keeps them.
 */
export const commentReadsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'comment-reads',
      schema: commentReadSchema,
      getKey: (read) => read.taskId,
      shapeOptions: shapeOptions('comment-reads', commentReadsShapeFetch),
    }),
    1,
  ),
);

/**
 * The signed-in user's activity notifications (ADR 0023), one row per task, keyed by task: the
 * shape holds only their rows. Devices only move a row's `readAt` forward (`notificationsState.ts`).
 * Only from a server that keeps them, and started with the other background collections.
 */
export const notificationsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'notifications',
      schema: taskNotificationSchema,
      getKey: (notification) => notification.taskId,
      shapeOptions: shapeOptions('notifications', notificationsShapeFetch),
    }),
    1,
  ),
);

const backgroundCollections = [
  projectIconsCollection,
  taskGithubLinksCollection,
  githubReleasesCollection,
  taskGithubReleasesCollection,
  activityCollection,
  commentsCollection,
  commentReactionsCollection,
  linkPreviewsCollection,
  remindersCollection,
  commentReadsCollection,
  notificationsCollection,
];

/** Starts the collections a board's first paint does not need, and lets Electric catch up. */
function startBackgroundCollections() {
  startupPhases.releaseRemoteSync();
  for (const collection of backgroundCollections) collection.startSyncImmediate();
}
// Without a database there is nothing local to read first.
if (database) void startupPhases.criticalRows.then(startBackgroundCollections);
else startBackgroundCollections();

const writableCollections = {
  workspaces: workspacesCollection,
  projects: projectsCollection,
  statuses: statusesCollection,
  tasks: tasksCollection,
  comments: commentsCollection,
  commentReactions: commentReactionsCollection,
  tags: tagsCollection,
  taskTags: taskTagsCollection,
  taskRelations: taskRelationsCollection,
  reminders: remindersCollection,
  commentReads: commentReadsCollection,
  notifications: notificationsCollection,
};

type WritableCollection = (typeof writableCollections)[keyof typeof writableCollections];

/** How long to wait for Electric to stream a write back before letting it settle anyway. */
const SYNC_WAIT_MS = 30_000;

/**
 * Sends one queued transaction to the API, then waits until Electric streams it back so the
 * optimistic state hands over to synced rows without flicker. The outbox retries whatever
 * this throws, except `NonRetriableError`, which drops the write and rolls it back.
 */
async function pushWrites({
  transaction,
  idempotencyKey,
}: {
  transaction: Pick<OfflineTransaction, 'id' | 'mutations'> & { metadata: Record<string, unknown> };
  idempotencyKey: string;
}) {
  const waits: { collections: WritableCollection[]; txid: number }[] = [];
  const refused: Refusal[] = [];
  const accepted = new Set<PendingMutation>();
  try {
    // A workspace must exist before its projects. Preserve mutation order, also during a
    // retry after only the first requests reached the server.
    for (const mutation of transaction.mutations) {
      const sent = send(mutation, transaction.mutations, idempotencyKey, transaction.metadata);
      if (!sent) continue;
      const response = await sent.request;
      accepted.add(mutation);
      if (response.txid !== null) waits.push({ collections: sent.waitOn, txid: response.txid });
      if (response.tasksTxid !== undefined)
        waits.push({ collections: [tasksCollection], txid: response.tasksTxid });
      if (response.secondaryTagsTxid !== undefined)
        waits.push({ collections: [taskTagsCollection], txid: response.secondaryTagsTxid });
      if (response.refused?.length)
        refused.push({
          mutation,
          columns: refusedColumns(response.refused.map(({ field }) => field)),
        });
    }
  } catch (error) {
    const classified = classifyWriteError(error, transaction.metadata.quiet === true);
    if (classified instanceof NonRetriableError) {
      // Those without a request of their own were to go with one that did not get through.
      for (const mutation of transaction.mutations)
        if (!accepted.has(mutation)) refused.push({ mutation });
      await leaveOutbox(transaction.id, refused);
      settlePendingWrite(transaction.id);
    }
    throw classified;
  }
  updateSyncStatus({ offline: false, signedOut: false });
  settlePendingWrite(transaction.id);
  // Now rather than once it streams back: if this tab closed in between, the next one to take
  // the outbox over would send it again, over anything newer. The outbox removes it once more.
  await leaveOutbox(transaction.id, refused);
  await Promise.all(
    waits.flatMap(({ collections, txid }) =>
      // The server has the write; a slow stream only delays the hand-over.
      collections.map((collection) =>
        collection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false),
      ),
    ),
  );
}

type WriteResponse = TagWriteResponse & { refused?: RefusedField[] };

/** A change the server refused, whole or in some of its columns. */
interface Refusal {
  mutation: PendingMutation;
  columns?: readonly string[];
}

/**
 * Takes a write out of the outbox, and what the server refused of it out of the writes after it:
 * each holds the row as it was with the refused values. Both at once, so that a page that closes
 * in between leaves an outbox that can be sent as it is.
 */
async function leaveOutbox(id: string, refused: readonly Refusal[]) {
  try {
    const corrected = refused.flatMap((refusal) => dropFromLater(id, refusal));
    // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to them.
    const queue: OfflineTransaction[] = executor['scheduler'].getAllPendingTransactions();
    const later = [...queue, ...storing].filter(
      (write) => write.id !== id && write.mutations.some((each) => corrected.includes(each)),
    );
    if (later.length > 0) {
      // biome-ignore lint/complexity/useLiteralKeys: private, as above.
      const { serializer } = executor['outbox'] as unknown as {
        serializer: { serialize: (write: OfflineTransaction) => string };
      };
      const entries = later.map(
        (write) => [`tx:${write.id}`, serializer.serialize(write)] as const,
      );
      return await outboxStorage.replace(new Map(entries), `tx:${id}`);
    }
  } catch (error) {
    // They are still sent. Only a reload before that brings the refused values back.
    console.warn('The changes after a refused one could not be corrected', error);
  }
  await executor.removeFromOutbox(id).catch(() => {});
}

/** Corrects the changes made to a row after a refused one, and returns them. */
function dropFromLater(id: string, { mutation, columns }: Refusal): PendingMutation[] {
  const state = mutation.collection._state;
  const writes = [...state.transactions.values()];
  const place = writes.findIndex((write) => write.id === id);
  if (place < 0) return [];
  const later = writes
    .slice(place + 1)
    .filter((write) => write.state === 'pending' || write.state === 'persisting')
    .flatMap((write) => write.mutations)
    .filter(({ globalKey }) => globalKey === mutation.globalKey);
  if (mutation.type !== 'update') {
    // An update shows as the whole row, also of one that was not created. One that was not
    // deleted after all shows it again (`hideDeleted`).
    const until = later.findIndex(({ type }) => type !== 'update');
    for (const update of until < 0 ? later : later.slice(0, until))
      update.optimistic = mutation.type === 'delete';
    state.recomputeOptimisticState(true);
    return [];
  }
  const corrected = dropRefused(mutation, later, state.syncedData.get(mutation.key), columns);
  state.recomputeOptimisticState(true);
  return corrected;
}

/** One mutation's request, and the collections whose shapes will stream its transaction. */
interface Sent {
  request: Promise<WriteResponse>;
  waitOn: WritableCollection[];
}

const sending = (request: Promise<WriteResponse>, ...waitOn: WritableCollection[]): Sent => ({
  request,
  waitOn,
});

const deletedInWrite = (mutations: readonly PendingMutation[], collectionId: string, key: string) =>
  mutations.some(
    (other) =>
      other.type === 'delete' && other.collection.id === collectionId && String(other.key) === key,
  );

/**
 * The API call for one mutation, or null when there is nothing to send. `mutations` is the
 * whole write, since some rows travel with another's request.
 */
function send(
  mutation: PendingMutation,
  mutations: readonly PendingMutation[],
  idempotencyKey: string,
  metadata: Record<string, unknown> = {},
): Sent | null {
  const key = String(mutation.key);
  const deletedTags = new Set(
    mutations
      .filter((other) => other.collection.id === tagsCollection.id && other.type === 'delete')
      .map((other) => String(other.key)),
  );
  if (mutation.collection.id === workspacesCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(
          api.createWorkspace(createWorkspaceSchema.parse(mutation.modified)),
          workspacesCollection,
        );
      case 'update': {
        const changes = updateWorkspaceSchema.parse(mutation.changes);
        // A write that changes no synced column would never have its txid streamed back.
        return Object.keys(changes).length === 0
          ? null
          : sending(api.updateWorkspace(key, changes), workspacesCollection);
      }
      case 'delete':
        return sending(api.deleteWorkspace(key), workspacesCollection);
    }
  }
  if (mutation.collection.id === projectsCollection.id) {
    switch (mutation.type) {
      case 'insert': {
        // A new project's statuses are created with it, in the same request.
        const statuses = mutations.flatMap((other) =>
          other.type === 'insert' &&
          other.collection.id === statusesCollection.id &&
          (other.modified as Status).projectId === key
            ? [other.modified as Status]
            : [],
        );
        return sending(
          api.createProject(projectCreateRequest(mutation.modified as Project, statuses)),
          projectsCollection,
          statusesCollection,
        );
      }
      case 'update': {
        const body = projectUpdateRequest(
          mutation.original as Project,
          mutation.modified as Project,
          mutation.changes as Partial<Project>,
        );
        return body ? sending(api.updateProject(key, body), projectsCollection) : null;
      }
      case 'delete': {
        // A delete queued before projects had a trash meant "delete"; it now trashes.
        if ((mutation.original as Partial<Project>).deletedAt == null)
          return sending(api.updateProject(key, { trashed: true }), projectsCollection);
        // The purge removes the project's statuses and tasks too, which the device deleted in
        // the same write. Wait for them as well, but only on shapes that will stream it.
        const dependents = [tasksCollection, tagsCollection, taskTagsCollection].filter(
          (collection) =>
            mutations.some(
              (other) =>
                other.type === 'delete' &&
                other.collection.id === collection.id &&
                (other.original as { projectId: string }).projectId === key,
            ),
        );
        return sending(
          api.purgeProject(key),
          projectsCollection,
          statusesCollection,
          ...dependents,
        );
      }
    }
  }
  if (mutation.collection.id === statusesCollection.id) {
    switch (mutation.type) {
      case 'insert': {
        const status = mutation.modified as Status;
        const withProject = mutations.some(
          (other) =>
            other.type === 'insert' &&
            other.collection.id === projectsCollection.id &&
            String(other.key) === status.projectId,
        );
        return withProject
          ? null
          : sending(api.createStatus(createStatusSchema.parse(status)), statusesCollection);
      }
      case 'update': {
        const body = statusUpdateRequest(mutation.changes as Partial<Status>);
        return body ? sending(api.updateStatus(key, body), statusesCollection) : null;
      }
      case 'delete':
        // Purging a project removes its statuses on the server.
        return deletedInWrite(
          mutations,
          projectsCollection.id,
          (mutation.original as Status).projectId,
        )
          ? null
          : sending(api.deleteStatus(key), statusesCollection);
    }
  }
  if (mutation.collection.id === tagsCollection.id) {
    const tag = (mutation.type === 'delete' ? mutation.original : mutation.modified) as Tag;
    if (deletedInWrite(mutations, projectsCollection.id, tag.projectId)) return null;
    switch (mutation.type) {
      case 'insert':
        return sending(api.createTag(tagCreateRequest(mutation.modified as Tag)), tagsCollection);
      case 'update': {
        // The server derives the new position from the parent change on replay.
        const { position: _position, ...changes } = mutation.changes as Partial<Tag>;
        return sending(api.updateTag(key, updateTagSchema.parse(changes)), tagsCollection);
      }
      case 'delete':
        return tag.parentId && deletedInWrite(mutations, tagsCollection.id, tag.parentId)
          ? null
          : sending(api.deleteTag(key), tagsCollection);
    }
  }
  if (mutation.collection.id === taskTagsCollection.id) {
    const row = (mutation.type === 'delete' ? mutation.original : mutation.modified) as TaskTag;
    const task = mutations.find(
      (other) => other.collection.id === tasksCollection.id && String(other.key) === row.taskId,
    );
    // Creates carry initial secondaries. Branch deletion/purges derive cleanup on the server.
    if (
      deletedTags.has(row.tagId) ||
      (task && (task.type === 'insert' || task.type === 'delete')) ||
      deletedInWrite(mutations, projectsCollection.id, row.projectId)
    )
      return null;
    return sending(
      api
        .updateTask(row.taskId, {
          changeId: changeIdFor(idempotencyKey, key),
          changes: { secondaryTags: [{ tagId: row.tagId, present: mutation.type !== 'delete' }] },
        })
        .then((response) => {
          reportRefusedChanges(row.taskId, response.refused, changeIdFor(idempotencyKey, key));
          return response;
        }),
      tasksCollection,
    );
  }
  if (mutation.collection.id === tasksCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(
          api.createTask(taskCreateFromWrite(mutation.modified as Task, mutations)),
          tasksCollection,
        );
      case 'update': {
        // A deleted branch clears current server assignments atomically.
        const original = mutation.original as Task;
        if (
          original.primaryTagId &&
          deletedTags.has(original.primaryTagId) &&
          Object.keys(mutation.changes).every((field) => field === 'primaryTagId')
        )
          return null;
        const body = taskUpdateRequest(
          mutation.original as Task,
          mutation.modified as Task,
          mutation.changes as Partial<Task>,
          changeIdFor(idempotencyKey, key),
        );
        if (!body) return null;
        return sending(
          api.updateTask(key, body).then((response) => {
            if (body.changes.description) {
              try {
                settleDescriptionDraft(
                  key,
                  body.changes.description.after,
                  response.refused.some((field) => field.field === 'description'),
                );
              } catch {
                // A recovery draft must not turn an acknowledged write into a retry.
                toast.error('Description recovery could not be stored on this device');
              }
            }
            reportRefusedChanges(key, response.refused, body.changeId);
            return response;
          }),
          tasksCollection,
        );
      }
      case 'delete': {
        // Purging a task or project removes the subtasks and tasks under it on the server.
        const task = mutation.original as Task;
        if (
          deletedInWrite(mutations, projectsCollection.id, task.projectId) ||
          (task.parentId !== null && deletedInWrite(mutations, tasksCollection.id, task.parentId))
        )
          return null;
        const taskIds = new Set([
          key,
          ...mutations.flatMap((other) =>
            other.type === 'delete' &&
            other.collection.id === tasksCollection.id &&
            (other.original as Task).parentId === key
              ? [String(other.key)]
              : [],
          ),
        ]);
        const assignmentsGo = mutations.some(
          (other) =>
            other.type === 'delete' &&
            other.collection.id === taskTagsCollection.id &&
            taskIds.has((other.original as TaskTag).taskId),
        );
        return sending(
          api.purgeTask(key),
          tasksCollection,
          ...(assignmentsGo ? [taskTagsCollection] : []),
        );
      }
    }
  }
  if (mutation.collection.id === taskRelationsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(
          api.createTaskRelation(taskRelationCreateRequest(mutation.modified as TaskRelation)),
          taskRelationsCollection,
        );
      case 'update':
        // A relation is replaced, never edited.
        return null;
      case 'delete':
        return sending(api.deleteTaskRelation(key), taskRelationsCollection);
    }
  }
  if (mutation.collection.id === commentsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(
          api.createComment(commentCreateRequest(mutation.modified as Comment)),
          commentsCollection,
        );
      case 'update': {
        const body = commentUpdateRequest(mutation.changes as Partial<Comment>);
        return body ? sending(api.updateComment(key, body), commentsCollection) : null;
      }
      case 'delete':
        return sending(api.deleteComment(key), commentsCollection);
    }
  }
  if (mutation.collection.id === commentReactionsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(
          api.addCommentReaction(
            commentReactionCreateRequest(mutation.modified as CommentReaction),
          ),
          commentReactionsCollection,
        );
      case 'update':
        // A reaction is added or removed, never edited.
        return null;
      case 'delete': {
        const reaction = mutation.original as CommentReaction;
        // Gone with a comment deleted in the same write.
        if (deletedInWrite(mutations, commentsCollection.id, reaction.commentId)) return null;
        return sending(api.removeCommentReaction(key), commentReactionsCollection);
      }
    }
  }
  if (mutation.collection.id === remindersCollection.id) {
    // A reminder is saved whole, so replaying an insert or an update is the same request. A
    // server without reminders holds the write back as a compatibility wait (ADR 0021).
    return mutation.type === 'delete'
      ? sending(api.deleteReminder(key), remindersCollection)
      : sending(
          api.saveReminder(key, saveReminderSchema.parse(mutation.modified)),
          remindersCollection,
        );
  }
  if (mutation.collection.id === commentReadsCollection.id) {
    // Read with notifications, the server advances comment reads itself (ADR 0023).
    if (mutations.some((other) => other.collection.id === notificationsCollection.id)) return null;
    // Every task a write marks goes in one request, sent with the first; rows are never deleted.
    const reads = mutations.filter(
      (other) => other.collection.id === commentReadsCollection.id && other.type !== 'delete',
    );
    if (reads[0] !== mutation) return null;
    return sending(
      api.markCommentReads({
        reads: reads.map((read) => ({
          taskId: String(read.key),
          readAt: (read.modified as CommentRead).readAt,
        })),
      }),
      commentReadsCollection,
    );
  }
  if (mutation.collection.id === notificationsCollection.id) {
    // A device only marks rows read. One request carries the write: a catch-up's cutoff, or
    // every task it marks, through the time each was read up to (ADR 0023).
    const reads = mutations.filter(
      (other) => other.collection.id === notificationsCollection.id && other.type === 'update',
    );
    if (reads[0] !== mutation) return null;
    return sending(
      api.markNotificationsRead(
        notificationReadsRequest(
          reads.map((read) => ({
            taskId: String(read.key),
            readAt: (read.modified as TaskNotification).readAt,
          })),
          metadata.notificationCatchUp,
        ),
      ),
      notificationsCollection,
    );
  }
  throw new NonRetriableError(`Writes to ${mutation.collection.id} are not supported`);
}

/**
 * Sorts a failed write into one to retry (the connection or the server may come back, or
 * the user may sign in again) and one that will never succeed. Retried errors get fixed
 * messages: the outbox gives up on any whose message mentions some 4xx status codes.
 */
function classifyWriteError(error: unknown, quiet: boolean): Error {
  // A protocol mismatch must never become a permanent rejection that discards local edits.
  if (error instanceof CompatibilityError) return new Error(error.message);
  if (error instanceof NonRetriableError) return reject(error.message, quiet);
  if (error instanceof z.ZodError) return reject('Invalid change', quiet);
  if (error instanceof ApiError) {
    if (error.status === 401) {
      // A replaced token says nothing about the current session; the retry sends the new one.
      if (!error.staleToken) updateSyncStatus({ signedOut: true });
      return new Error('Waiting for sign-in');
    }
    if (error.status >= 500 || error.status === 408 || error.status === 429) {
      updateSyncStatus({ offline: true });
      return new Error('Server unavailable');
    }
    // Refused, so the server is there, and no later success of this write will say so.
    updateSyncStatus({ offline: false });
    // A 404 is an edit to something deleted on another device before it arrived.
    if (error.status === 404) return reject('It was deleted on another device.', quiet);
    return reject(writeRefusalMessage(error.message) ?? 'The server turned it down.', quiet);
  }
  // `fetch` rejects when the server cannot be reached.
  updateSyncStatus({ offline: true });
  return new Error('Server unreachable');
}

function reject(reason: string, quiet: boolean) {
  if (!quiet) reportUnsaved(reason);
  return new NonRetriableError(reason);
}

function reportUnsaved(reason: string) {
  toast.error('A change could not be saved', { description: reason });
}

const onlineDetector = createOnlineDetector();

/**
 * Writes found in the outbox rather than made here. They are already durable, so leaving the
 * page does not wait for them.
 */
const restoredWrites = new Set<string>();

/** When each write found in the outbox was made. */
const queuedAt = new Map<string, Date>();

/** Counts what the outbox holds as this tab takes it over, at its start or from another tab. */
function countRestoredWrites(queued: readonly { id: string; createdAt: Date }[]) {
  queuedAt.clear();
  for (const { id, createdAt } of queued) queuedAt.set(id, createdAt);
  const held = new Set(queued.map(({ id }) => id));
  // Counted while another tab kept the outbox, which has sent them since.
  for (const id of restoredWrites) if (!held.has(id)) settlePendingWrite(id);
  for (const id of held) {
    restoredWrites.add(id);
    addPendingWrite(id);
  }
}

/**
 * The outbox: writes are stored on the device before they are sent, and sent in order,
 * retrying until the server has them. Only one tab per user keeps the outbox, and the next in
 * line takes it over when that one closes, or as soon as it has something to write after that;
 * the others send their writes straight away and need a connection.
 */
const leader = OutboxLeader.isSupported()
  ? new OutboxLeader(`throw-outbox-${user?.id ?? ''}`)
  : undefined;
const outboxStorage = createOutboxStorage(user?.id ?? null);
const executor = startOfflineExecutor({
  collections: writableCollections,
  mutationFns: { push: pushWrites },
  storage: outboxStorage,
  // Without Web Locks the executor falls back to electing a leader over a BroadcastChannel.
  leaderElection: leader,
  onlineDetector,
  beforeRetry: (queued) => {
    countRestoredWrites(queued);
    return orderQueuedWrites(queued);
  },
  onLeadershipChange: (isLeader) => updateSyncStatus({ sharedTab: !isLeader }),
});

/** The reading of what the outbox already held, until it is done. */
let reading: Promise<void> | null = null;
/** Whether the last reading failed, so that what the outbox holds is still to be sent. */
let unread = false;
// biome-ignore lint/complexity/useLiteralKeys: private, as below.
const readQueue = executor['loadAndReplayTransactions'].bind(executor);
function readOutbox() {
  unread = false;
  const read = readQueue()
    .then(showInOrder)
    .finally(() => {
      reading = null;
    });
  reading = read;
  // A page still opens without its outbox; the next write, or a return to the app, tries again.
  return read.catch((error: unknown) => {
    unread = true;
    console.warn('Could not read the changes waiting on this device', error);
  });
}

type OptimisticState = Collection['_state'];

/** Whether the server only changes the row while it has it. It saves a reminder either way. */
const needsRow = ({ collection }: PendingMutation) => collection.id !== remindersCollection.id;

/**
 * Shows the writes found in the outbox by when they were made. The package restores them as if
 * they were made now, and the newest write to a row is the one that shows, so an older one would
 * cover what was written here just before.
 */
function showInOrder() {
  const touched = new Set<OptimisticState>();
  const older: PendingMutation[] = [];
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to them.
  for (const [id, restored] of executor['restorationTransactions']) {
    const createdAt = queuedAt.get(id);
    if (!createdAt) continue;
    const states = new Set<OptimisticState>(
      restored.mutations.map(({ collection }: PendingMutation) => collection._state),
    );
    // Out and in again, since they are sorted as they go in.
    for (const state of states) state.transactions.delete(restored.id);
    restored.createdAt = createdAt;
    // Refused, it would take the ones after it off the screen, though they are still to be sent.
    const rollback = restored.rollback.bind(restored);
    restored.rollback = () => rollback({ isSecondaryRollback: true });
    hideDeleted(restored.mutations.filter(needsRow), older);
    older.push(...restored.mutations);
    for (const state of states) {
      state.transactions.set(restored.id, restored);
      touched.add(state);
    }
  }
  for (const state of touched) state.recomputeOptimisticState(true);
}

// biome-ignore lint/complexity/useLiteralKeys: private, and the only way to learn of a takeover's.
executor['loadAndReplayTransactions'] = readOutbox;
// biome-ignore lint/complexity/useLiteralKeys: private, as above.
const persist = executor['persistTransaction'].bind(executor);
async function persistWrite(queued: OfflineTransaction) {
  storing.add(queued);
  try {
    await persist(queued);
  } finally {
    storing.delete(queued);
  }
}
const rebasedFields = new Set<string>();
/** The writes on their way into the outbox. The package queues each once it is stored. */
const storing = new Set<OfflineTransaction>();

/**
 * Stores a write after the older ones. A tab that takes the outbox over can be written to before
 * it has read it (`early`), and the package would send that write ahead of them. A write is
 * refused, and reported, if they cannot be read.
 */
async function persistAfterOlder(queued: OfflineTransaction, early = false) {
  if (unread) void readOutbox();
  if (!reading && !early) return persistWrite(queued);
  if (reading) await reading;
  // biome-ignore lint/complexity/useLiteralKeys: private, as above.
  const older = [...executor['restorationTransactions'].values()].flatMap(
    ({ mutations }) => mutations,
  );
  // In place, since these are also the ones that show.
  rebaseWrite(queued.mutations, older, rebasedFields);
  hideDeleted(queued.mutations.filter(needsRow), older);
  for (const state of new Set(queued.mutations.map(({ collection }) => collection._state)))
    state.recomputeOptimisticState(true);
  // Such as a task put elsewhere in a column that the older one moved it out of.
  const empty = queued.mutations.every(
    ({ type, changes }) => type === 'update' && Object.keys(changes).length === 0,
  );
  if (empty) executor.resolveTransaction(queued.id, undefined);
  else await persistWrite(queued);
}
// biome-ignore lint/complexity/useLiteralKeys: private, as above.
executor['persistTransaction'] = (queued: OfflineTransaction) => persistAfterOlder(queued);

/** Stores a write made after the tab with the outbox closed, once this tab has the outbox. */
async function persistTakingOver(queued: OfflineTransaction) {
  // What the closed tab left goes first. Sent after this write, it would undo it.
  await leader?.takeOver();
  if (executor.isOfflineEnabled) return persistAfterOlder(queued, true);
  // Another tab had the outbox first.
  const { id, mutations, metadata, idempotencyKey } = queued;
  await pushWrites({ transaction: { id, mutations, metadata: metadata ?? {} }, idempotencyKey });
  executor.resolveTransaction(id, undefined);
}

const updateConnection = () => updateSyncStatus({ offline: !onlineDetector.isConnected() });
updateConnection();
window.addEventListener('offline', updateConnection);
onlineDetector.subscribe(() => {
  updateConnection();
  if (unread) void readOutbox();
});

// Restores the writes an earlier visit left in the outbox, so they show until they sync.
await executor.waitForInit();
// In a tab without the outbox they settle only if it takes the outbox over, since the tab that
// has it sends them.
for (const queued of await executor.peekOutbox().catch(() => [])) {
  restoredWrites.add(queued.id);
  addPendingWrite(queued.id, { elsewhere: !executor.isOfflineEnabled });
}

/**
 * Applies the changes `mutate` makes to the collections optimistically and queues them for
 * the server. The returned transaction's `isPersisted.promise` settles once the server has
 * them, which offline can be much later.
 */
export function write(
  mutate: () => void,
  {
    quiet = false,
    notificationCatchUp,
  }: {
    /** For a write the user did not ask for, such as a read mark: failures stay silent. */
    quiet?: boolean;
    /** Sends the write's notification reads as one catch-up (`notificationsState.ts`). */
    notificationCatchUp?: NotificationCatchUp;
  } = {},
): Transaction {
  if (user && localStorage.getItem(removedKey(user.id)) === 'true') {
    const reason = 'This account is signing out. Changes cannot be saved.';
    if (!quiet) reportUnsaved(reason);
    throw new Error(reason);
  }
  const options = {
    mutationFnName: 'push',
    autoCommit: false,
    metadata: notificationCatchUp ? { quiet, notificationCatchUp } : { quiet },
    // Ordered within a millisecond, unlike the outbox's own times (see `orderQueuedWrites`).
    idempotencyKey: uuidv7(),
  };
  const offline =
    !executor.isOfflineEnabled && leader?.isVacant()
      ? new OfflineTransactionAPI(options, pushWrites, persistTakingOver, executor)
      : executor.createOfflineTransaction(options);
  noteLocalWrite();
  const transaction = offline.mutate(mutate);
  addPendingWrite(transaction.id);
  offline.commit().then(
    () => settlePendingWrite(transaction.id),
    (error: unknown) => {
      settlePendingWrite(transaction.id);
      // `pushWrites` reports the changes the server refused. Anything else failed on the
      // device: in a tab without the outbox, a write that could not be sent straight away.
      if (!(error instanceof NonRetriableError) && !quiet) {
        reportUnsaved(
          getSyncStatus().sharedTab
            ? 'Throw is open in another tab, and only that tab can save changes offline.'
            : 'It could not be stored on this device.',
        );
      }
    },
  );
  return transaction;
}

/**
 * Signs out of this device: forgets writes that have not synced and deletes the device's
 * copy of the user's data. The page must reload afterwards. Rejects, with all but the database
 * gone, while another tab has that open.
 */
export async function clearLocalData() {
  // One that cannot be read is still deleted below.
  await executor.clearOutbox().catch(() => {});
  executor.dispose();
  try {
    await database?.destroy();
  } finally {
    if (user) deleteOutbox(user.id);
    clearCommentDrafts();
    clearDescriptionDrafts();
  }
}

/** The signed-in user's workspaces, unordered, and whether they are still loading. */
export function useWorkspaces() {
  const { data = [], isLoading } = useLiveQuery((q) => q.from({ workspace: workspacesCollection }));
  // A must-refetch on resume empties workspaces a moment, which would drop the shell to Loading.
  return { workspaces: useSteadyRows(data), isLoading };
}

/**
 * Every project in the user's workspaces, unordered. Rows stay through a re-fetch on
 * reconnecting (`useSteadyRows`), as do statuses and tasks.
 */
export function useProjects() {
  const { data = [], isLoading } = useLiveQuery((q) => q.from({ project: projectsCollection }));
  return { projects: useSteadyRows(data), isLoading };
}

/** Every status of the user's projects, unordered. */
export function useStatuses() {
  const { data = [], isLoading } = useLiveQuery((q) => q.from({ status: statusesCollection }));
  return { statuses: useSteadyRows(data), isLoading };
}

/** Every task and subtask in the user's projects, unordered, trashed ones included. */
export function useTasks() {
  const { data = [], isLoading } = useLiveQuery((q) => q.from({ task: tasksCollection }));
  return { tasks: useSteadyRows(data), isLoading };
}

/**
 * A task's timeline as the device holds it now: its log entries and comments in the server's
 * order, with comments not yet received by the server last (see `taskTimeline`).
 */
export function readTaskTimeline(taskId: string) {
  return taskTimeline(
    [...activityCollection.values()].filter((entry) => entry.taskId === taskId),
    [...commentsCollection.values()].filter((comment) => comment.taskId === taskId),
  );
}

/** `readTaskTimeline`, kept up to date. */
export function useTaskTimeline(taskId: string) {
  const entries = useLiveQuery(
    (q) => q.from({ entry: activityCollection }).where(({ entry }) => eq(entry.taskId, taskId)),
    [taskId],
  );
  const comments = useLiveQuery(
    (q) =>
      q.from({ comment: commentsCollection }).where(({ comment }) => eq(comment.taskId, taskId)),
    [taskId],
  );
  return {
    timeline: taskTimeline(entries.data ?? [], comments.data ?? []),
    isLoading: entries.isLoading || comments.isLoading,
  };
}

const emptyTags: Tag[] = [];

export function useTags(projectId: string) {
  const { data, isLoading } = useLiveQuery(
    (q) => q.from({ tag: tagsCollection }).where(({ tag }) => eq(tag.projectId, projectId)),
    [projectId],
  );
  // Keep the result stable between sync changes: the board adapts it in a layout effect.
  return { tags: data ?? emptyTags, isLoading };
}
/** Every tag of the user's projects, for the workspace board's cards. */
export function useAllTags() {
  const { data, isLoading } = useLiveQuery((q) => q.from({ tag: tagsCollection }));
  return { tags: data ?? emptyTags, isLoading };
}

/** Every secondary tag assignment, for board cards and search. */
export function useAllTaskTags() {
  const { data, isLoading } = useLiveQuery((q) => q.from({ assignment: taskTagsCollection }));
  return { taskTags: data ?? emptyTaskTags, isLoading };
}
const emptyTaskTags: TaskTag[] = [];

/**
 * Every synced activity entry, for the boards' Updated sort. The log always syncs, so reading
 * all of it costs no extra sync, only the pass that finds each task's latest change.
 */
export function useActivity() {
  const { data } = useLiveQuery((q) => q.from({ entry: activityCollection }));
  return useSteadyRows(data ?? emptyActivity);
}
const emptyActivity: ActivityEntry[] = [];

/** Every synced comment, for the boards' comment counts. Comments always sync. */
export function useComments() {
  const { data } = useLiveQuery((q) => q.from({ comment: commentsCollection }));
  return useSteadyRows(data ?? emptyComments);
}
const emptyComments: Comment[] = [];

/** One project's secondary tag assignments, for its board's cards. */
export function useProjectTaskTags(projectId: string) {
  const { data } = useLiveQuery(
    (q) =>
      q
        .from({ assignment: taskTagsCollection })
        .where(({ assignment }) => eq(assignment.projectId, projectId)),
    [projectId],
  );
  return data ?? emptyTaskTags;
}

export function useTaskTags(taskId: string) {
  const { data, isLoading } = useLiveQuery(
    (q) =>
      q
        .from({ assignment: taskTagsCollection })
        .where(({ assignment }) => eq(assignment.taskId, taskId)),
    [taskId],
  );
  return { taskTags: data ?? emptyTaskTags, isLoading };
}

const emptyReactions: CommentReaction[] = [];

/** The reactions on one task's comments, for its comment cards. */
export function useTaskCommentReactions(taskId: string) {
  const { data = emptyReactions } = useLiveQuery(
    (q) =>
      q
        .from({ reaction: commentReactionsCollection })
        .where(({ reaction }) => eq(reaction.taskId, taskId)),
    [taskId],
  );
  return useSteadyRows(data);
}

const emptyTaskComments: Comment[] = [];

/** One task's comments, for the links in them. */
export function useTaskComments(taskId: string) {
  const { data = emptyTaskComments, isLoading } = useLiveQuery(
    (q) =>
      q.from({ comment: commentsCollection }).where(({ comment }) => eq(comment.taskId, taskId)),
    [taskId],
  );
  return { comments: useSteadyRows(data, taskId), isLoading };
}

const emptyLinkPreviews: LinkPreview[] = [];

/** One workspace's link previews, by normalized URL. */
export function useLinkPreviews(workspaceId: string) {
  const { data = emptyLinkPreviews } = useLiveQuery(
    (q) =>
      q
        .from({ preview: linkPreviewsCollection })
        .where(({ preview }) => eq(preview.workspaceId, workspaceId)),
    [workspaceId],
  );
  const rows = useSteadyRows(data, workspaceId);
  return useMemo(() => new Map(rows.map((row) => [row.url, row])), [rows]);
}

const emptyReminders: Reminder[] = [];
const noReminders: ReadonlyMap<string, Reminder> = new Map();

/** Publish a hydrated local snapshot, including changes to effective trash or notification titles. */
export function watchReminderAlarms(listener: (alarms: ReminderAlarm[]) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let recheck: ReturnType<typeof setTimeout> | undefined;
  let steady: Steady<ReminderAlarm> = { rows: [], emptySince: null };
  const changed = () => {
    if (trackLocalRows && !startupPhases.isReady(['reminders', 'tasks', 'projects'])) return;
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      const alarms = [...remindersCollection.values()].flatMap((reminder) => {
        const task = tasksCollection.get(reminder.taskId);
        if (!task || task.deletedAt || projectsCollection.get(task.projectId)?.deletedAt !== null)
          return [];
        if (task.parentId && tasksCollection.get(task.parentId)?.deletedAt !== null) return [];
        // A spent reminder can still be snoozed from its outstanding notification.
        return reminderAlarm(reminder, task.title, true) ?? [];
      });
      // A reconnect that fetches a shape again empties it a moment before its rows return.
      // Android would drop every timer in between, so keep the last alarms as the board does.
      steady = steadyRows(steady, alarms, performance.now());
      clearTimeout(recheck);
      if (steady.emptySince === null) listener(alarms);
      else recheck = setTimeout(changed, RESET_HOLD_MS - (performance.now() - steady.emptySince));
    }, 250);
  };
  const stopReady = startupPhases.subscribe(changed);
  const subscriptions = [remindersCollection, tasksCollection, projectsCollection].map(
    (collection) => collection.subscribeChanges(changed),
  );
  changed();
  return () => {
    clearTimeout(timer);
    clearTimeout(recheck);
    stopReady();
    for (const subscription of subscriptions) subscription.unsubscribe();
  };
}

/**
 * The user's reminders by task, for board cards. Most tasks have none, and the collection
 * arrives after the board has drawn: while it holds none, every card keeps the same value, so
 * its arrival redraws no card, least of all one in motion.
 */
export function useReminders(): ReadonlyMap<string, Reminder> {
  const { data = emptyReminders } = useLiveQuery((q) => q.from({ reminder: remindersCollection }));
  const rows = useSteadyRows(data);
  return useMemo(
    () => (rows.length === 0 ? noReminders : new Map(rows.map((row) => [row.taskId, row]))),
    [rows],
  );
}

const emptyCommentReads: CommentRead[] = [];
const noCommentReads: ReadonlyMap<string, number> = new Map();

/**
 * How far the signed-in user has read each task's comments on any device (THR-240), as epoch
 * milliseconds by task. Empty from a server without them, and steady as `useReminders` is.
 */
export function useCommentReads(): ReadonlyMap<string, number> {
  const { data = emptyCommentReads } = useLiveQuery((q) =>
    q.from({ read: commentReadsCollection }),
  );
  const rows = useSteadyRows(data);
  return useMemo(
    () =>
      rows.length === 0
        ? noCommentReads
        : new Map(rows.map((row) => [row.taskId, Date.parse(row.readAt)])),
    [rows],
  );
}

const emptyNotifications: TaskNotification[] = [];

/**
 * The signed-in user's activity notifications (ADR 0023), one per task, read or not. Empty from
 * a server without them, and steady through a shape's reload as `useReminders` is.
 */
export function useNotifications(): readonly TaskNotification[] {
  const { data = emptyNotifications } = useLiveQuery((q) =>
    q.from({ notification: notificationsCollection }),
  );
  return useSteadyRows(data);
}

/** One task's notification for the signed-in user, if it has one. */
export function useTaskNotification(taskId: string): TaskNotification | undefined {
  const { data } = useLiveQuery(
    (q) =>
      q
        .from({ notification: notificationsCollection })
        .where(({ notification }) => eq(notification.taskId, taskId)),
    [taskId],
  );
  return data?.[0];
}

/** One task's reminder for the signed-in user, if they set one. */
export function useTaskReminder(taskId: string): Reminder | undefined {
  const { data } = useLiveQuery(
    (q) =>
      q
        .from({ reminder: remindersCollection })
        .where(({ reminder }) => eq(reminder.taskId, taskId)),
    [taskId],
  );
  return data?.[0];
}

/**
 * Calls `found` with a task once this device has it, which a task just tapped in a reminder
 * may not yet, or gives up after `timeoutMs`.
 */
export function whenTaskSynced(taskId: string, found: (task: Task) => void, timeoutMs: number) {
  const task = tasksCollection.get(taskId);
  if (task) {
    found(task);
    return;
  }
  let done = false;
  const finish = () => {
    done = true;
    clearTimeout(timer);
    subscription.unsubscribe();
  };
  const subscription = tasksCollection.subscribeChanges(() => {
    const arrived = tasksCollection.get(taskId);
    if (done || !arrived) return;
    finish();
    found(arrived);
  });
  const timer = setTimeout(finish, timeoutMs);
}

const emptyRelations: TaskRelation[] = [];

/** Every task relation in the user's workspaces, for board cards and the task view. */
export function useTaskRelations() {
  const { data = emptyRelations, isLoading } = useLiveQuery((q) =>
    q.from({ relation: taskRelationsCollection }),
  );
  return { relations: useSteadyRows(data), isLoading };
}

/** A reload must wait for in-flight writes to reach durable storage or the server. */
export async function waitForPendingWritesStored(): Promise<void> {
  const deadline = Date.now() + 10_000;
  const unstored = () => getPendingWriteIds().filter((id) => !restoredWrites.has(id));
  while (unstored().length) {
    const queued = new Set((await executor.peekOutbox()).map((write) => write.id));
    if (unstored().every((id) => queued.has(id))) return;
    if (Date.now() >= deadline) {
      throw new Error('Changes are still being saved. Wait a moment and try reloading again.');
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

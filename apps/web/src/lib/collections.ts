import { Capacitor } from '@capacitor/core';
import { BackoffDefaults, snakeCamelMapper } from '@electric-sql/client';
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
  type Attachment,
  activityEntrySchema,
  attachmentSchema,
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
  updateAttachmentSchema,
  updateTagSchema,
  updateWorkspaceSchema,
  workspaceSchema,
} from '@throw/shared';
import { useMemo, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { ApiError, api } from './api';
import { filesStored } from './attachmentStore';
import { getAuthToken, pageAccountGone, resolveSignedInUser } from './auth';
import { catchUp } from './catchUp';
import { clearCommentDrafts } from './commentDrafts';
import {
  CompatibilityError,
  heedingRetryAfter,
  isServerThere,
  noteFirstTry,
  onServerBack,
  watchWritesSent,
} from './compatibility';
import { clearDescriptionDrafts, settleDescriptionDraft } from './descriptionDrafts';
import { type DiscardPlan, planDiscard } from './discardPlan';
import { FinishedWrites, finishedWrites } from './finishedWrites';
import {
  createOnlineDetector,
  createOutboxStorage,
  deleteOutbox,
  openLocalDatabase,
  outboxName,
  queuedKey,
  queuedWriteIds,
  takenKey,
} from './localStore';
import { orderQueuedWrites } from './orderQueuedWrites';
import { keepTrying, OutboxLeader } from './outboxLeader';
import {
  dropRefused,
  hideDeleted,
  keepUnder,
  rebaseWrite,
  refusedColumns,
  setsSchedule,
} from './rebaseWrite';
import { reportRefusedChanges } from './refusedChanges';
import { getServerUrl } from './serverUrl';
import {
  attachmentsShapeFetch,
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
import { type LogPosition, logPositionSchema, ShapeLogs } from './shapeLog';
import { MAX_WAIT_MS, retryingShape, tryAgainSoon } from './shapeRetry';
import {
  ChangeHeldError,
  type GoesOn,
  holdChangesWhile,
  isHeld,
  isLeaving,
  onMarkChange,
  tellWhenHeld,
  untilSignOutMark,
} from './signOutMark';
import { CRITICAL_COLLECTIONS, startupPhases } from './startupPhases';
import {
  noteLocalWrite,
  RESET_HOLD_MS,
  type Steady,
  steadyRows,
  useSameRows,
  useSteadyRows,
} from './steadyRows';
import {
  addPendingWrite,
  getOwnPendingWriteIds,
  getPendingWriteIds,
  getPendingWriteIdsElsewhere,
  getSyncStatus,
  isSettledWrite,
  settlePendingWrite,
  subscribeToSyncStatus,
  updateSyncStatus,
} from './syncStatus';
import { FOREVER, overlayId, type TakenMutation, TakenWrites } from './takenWrites';
import { taskTimeline } from './timeline';
import { type SignalFor, UnansweredError, unlessUnanswered } from './unanswered';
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
const shapeOptions = (shape: string, fetch: typeof globalThis.fetch = shapeFetch) => {
  if (user) catchUp.watch(shape, shapeLogs.of(shape), fetch === shapeFetch);
  return {
    url: `${getServerUrl()}/api/shapes/${shape}`,
    fetchClient: shapeLogs.fetchFor(shape, retryingShape(heedingRetryAfter(fetch))),
    // For the answers it still retries by itself, which say when to come back.
    backoffOptions: { ...BackoffDefaults, maxDelay: MAX_WAIT_MS },
    headers: { Authorization: () => `Bearer ${getAuthToken() ?? ''}` },
    columnMapper: snakeCamelMapper(),
    // Server times are kept as ISO strings, which compare in order (see `timestampSchema`).
    parser: { timestamptz: parseTimestamptz },
  };
};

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
 * The files on those tasks and comments (ADR 0025). The server adds the rows as devices announce
 * files (`lib/attachments.ts`); through `write` they are only renamed and removed. Only from a
 * server that syncs them (ADR 0003).
 */
export const attachmentsCollection = createCollection(
  persisted(
    electricCollectionOptions({
      ...syncedLater,
      id: 'attachments',
      schema: attachmentSchema,
      getKey: (attachment) => attachment.id,
      shapeOptions: shapeOptions('attachments', attachmentsShapeFetch),
    }),
    1,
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
  attachmentsCollection,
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
  attachments: attachmentsCollection,
  tags: tagsCollection,
  taskTags: taskTagsCollection,
  taskRelations: taskRelationsCollection,
  reminders: remindersCollection,
  commentReads: commentReadsCollection,
  notifications: notificationsCollection,
};

type WritableCollection = (typeof writableCollections)[keyof typeof writableCollections];

/** Nothing of an account may be written down once it is being signed out. */
export const isSigningOut = () => user !== null && isLeaving(user.id);
/** Also while a sign-out counts the unsent changes again, which may call it off. */
const mayNotSave = () => user !== null && isHeld(user.id);

/** Once it has signed out, its mark goes too. A page that still holds a draft stays open meanwhile. */
const hasLeft = () => user !== null && pageAccountGone();

const outboxStorage = createOutboxStorage(
  user?.id ?? null,
  isSigningOut,
  () => {
    // Their user agreed to lose them, and signing in again does not bring them back.
    for (const id of getOwnPendingWriteIds()) givenUp.add(id);
    finished.forget();
  },
  hasLeft,
);

/** Takes the writes that are done out of the outbox, in order also when the device's storage fails. */
const finished = new FinishedWrites(outboxName(user?.id ?? ''), {
  save: async (done, changed, records) => {
    // What a sign-out has deleted is gone, and must not come back.
    const keys = done.filter((id) => !givenUp.has(id)).map(queuedKey);
    if (isSigningOut()) {
      // It may have deleted the outbox, which `replace` would open anew.
      for (const key of keys) await outboxStorage.delete(key);
      return;
    }
    // Another tab that has the outbox now has read them, and may have sent them.
    const writes = executor.isOfflineEnabled ? queuedWrites() : [];
    const entries = stored(writes.filter(({ id }) => changed.has(id) && !givenUp.has(id)));
    for (const [id, value] of records) entries.set(takenKey(id), value);
    if (keys.length + entries.size > 0) await outboxStorage.replace(entries, ...keys);
  },
  isLeaving: isSigningOut,
  untilStays: () => untilSignOutMark(() => !mayNotSave()),
});

/** The name of a part that the server took of a write: by a row, which is in one part only. */
const partOf = (id: string, globalKey: string | undefined) => `${id}:${globalKey}`;
/** The write that a part is of, or a whole one is. */
const writeOf = (taken: string) => taken.split(':', 1)[0] ?? taken;

/** Writes the server has taken, which stay on the device until their rows are (ADR 0002). */
const takenWrites = new TakenWrites(
  shapeLogs,
  writableCollections,
  database &&
    outboxStorage.taken && {
      store: {
        ...outboxStorage.taken,
        take: async (id, value) => {
          const write = writeOf(id);
          // The outbox never had it.
          if (sentDirectly.has(write))
            return outboxStorage.replace(new Map([[takenKey(id), value]]));
          const isKept = await (id === write
            ? finished.finish([id], value)
            : finished.split(write, id, value));
          if (!isKept) throw new Error('What the server has could not be kept.');
        },
        // One that is dropped as it waits for room goes from the device too, which may have stored it
        // though it said that it could not.
        revise: async (id, revise) => {
          const waits = await finished.revise(id, (value) => revise(value, true));
          if (!waits) await outboxStorage.taken?.revise(id, revise);
        },
      },
      rows: database.rows,
    },
);

/**
 * How far each collection's log had been read before a write was first sent, which it keeps with it
 * in the outbox. First that is where it was as the write was made, so that a page that closes before
 * its first try has ended leaves one too. A write queued by an app up to v0.5.4 has none, and those
 * apps read the rest of its metadata all the same.
 */
const placesSchema = z.object({ places: z.record(z.string(), logPositionSchema) });
/** The writes this page made and has not tried to send. */
const untried = new Set<string>();

/** The transactions that made a change which the server had already, as far as it says. */
const appliedSchema = z.object({
  appliedTxid: z.int().nullable().catch(null),
  appliedSecondaryTagsTxid: z.int().optional().catch(undefined),
});

/** How long to wait for Electric to stream a write back before letting it settle anyway. */
const SYNC_WAIT_MS = 30_000;

/**
 * Whether no change may leave now. Its user agreed to lose what waits when the account signs out.
 * One that a tab without the outbox sends goes on while the changes are counted again, since it is
 * not among them.
 */
const mayNotSend = (isQueued: boolean) => hasLeft() || (isQueued ? mayNotSave() : isSigningOut());
holdChangesWhile(() => mayNotSend(executor.isOfflineEnabled));

/**
 * Sends a change once it may leave. This is the one place that keeps the changes of an account that
 * is signing out, whatever woke the outbox. Such a change waits here rather than fail, so it is sent
 * as if nothing had happened if the account stays. One that has left cannot be called back.
 */
async function sendUnlessHeld<T>(id: string, isQueued: boolean, send: () => Promise<T>) {
  for (;;) {
    // What is held has not been sent since the server was last back.
    if (isQueued) hasSent = NOT_SENT;
    if (mayNotSend(isQueued)) await untilSignOutMark(() => !mayNotSend(isQueued));
    // Sent after all if its discard would not last.
    while (discarding.has(id)) await discarding.get(id);
    if (discarded.has(id) || givenUp.has(id)) throw new NonRetriableError('Discarded');
    const before = { lastTried, isUntried: untried.has(id) };
    // Not while it is held: a return in that time would delay the change once it may leave.
    if (isQueued) {
      if (lastTried !== id) noteFirstTry();
      lastTried = id;
    }
    try {
      return await send();
    } catch (error) {
      // Held only as it was about to leave. From the start again: the account may have a new token.
      if (!(error instanceof ChangeHeldError)) throw error;
      lastTried = before.lastTried;
      if (before.isUntried) untried.add(id);
      // By what refused it, or this would go round while that still does: this tab can have got the
      // outbox since it began to send this change directly.
      await untilSignOutMark(() => !mayNotSend(executor.isOfflineEnabled));
    }
  }
}

/** How often a tab looks whether the one with the outbox is done with the writes counted here. */
const ELSEWHERE_CHECK_MS = 1000;

/**
 * Sends one queued transaction to the API, then waits until Electric streams it back so the
 * optimistic state hands over to synced rows without flicker. The outbox retries whatever
 * this throws, except `NonRetriableError`, which drops the write and rolls it back.
 */
async function pushWrites({
  transaction,
  idempotencyKey,
}: {
  /** What the outbox has of it: its `mutations` are the ones it stores, and tries again. */
  transaction: Pick<OfflineTransaction, 'id' | 'mutations'> & { metadata: Record<string, unknown> };
  idempotencyKey: string;
}) {
  const { mutations } = transaction;
  const waits: { collections: WritableCollection[]; txid: number }[] = [];
  const refused: Refusal[] = [];
  const taken: TakenMutation[] = [];
  /** The changes the server has, also those it had from an earlier try. */
  const accepted = new Set<PendingMutation>();
  /** Those of requests that it named no transaction for, which would tell when they stream. */
  const unnamed = new Set<PendingMutation>();
  const requests = [...requestsOf(mutations)];
  /** How many of them are through. */
  let through = 0;
  if (!executor.isOfflineEnabled) sentDirectly.add(transaction.id);
  const isQueued = !sentDirectly.has(transaction.id);
  try {
    // What a discard has emptied is still in line here.
    if (requests.length === 0 && discarded.has(transaction.id))
      throw new NonRetriableError('Discarded');
    const firstPlaces = placesSchema.safeParse(transaction.metadata).data?.places ?? {};
    // A workspace must exist before its projects. Preserve mutation order, also during a
    // retry after only the first requests reached the server.
    for (const [index, [mutation, ...carried]] of requests.entries()) {
      through = index;
      const sent = await sendUnlessHeld(transaction.id, isQueued, async () => {
        if (untried.delete(transaction.id)) {
          // The writes before it may have streamed while it waited for them.
          for (const [id, place] of await placesOf(mutations)) if (place) firstPlaces[id] = place;
          // The outbox stores it again if this try fails.
          Object.assign(transaction.metadata, { places: firstPlaces });
        }
        const sentSince = watchWritesSent();
        if (isQueued) hasSent = sentSince;
        const places = await placesOf([mutation, ...carried]);
        let waitOn: WritableCollection[] = [];
        const request = (signalFor?: SignalFor) => {
          const { metadata } = transaction;
          const sending = send(mutation, mutations, idempotencyKey, metadata, signalFor);
          if (sending) waitOn = sending.waitOn;
          return sending && sending.request;
        };
        // What was sent directly is undone when it fails, so it is waited for.
        const sending = isQueued
          ? unlessUnanswered(
              partOf(transaction.id, mutation.globalKey),
              sentSince.beforeBack,
              (abort) => giveUp(transaction.id, abort),
              request,
            )
          : request();
        return sending && { places, waitOn, response: ownAnswer(await sending) };
      });
      if (!sent) continue;
      const { places, response } = sent;
      const applied = appliedSchema.parse(response);
      const columns = refusedColumns((response.refused ?? []).map(({ field }) => field));
      for (const each of [mutation, ...carried]) {
        accepted.add(each);
        const made = txidOf(each, mutation, response);
        const txid =
          made ??
          txidOf(each, mutation, {
            txid: applied.appliedTxid,
            secondaryTagsTxid: applied.appliedSecondaryTagsTxid,
          });
        const changes = sentFields(each, each === mutation ? columns : []);
        const isEmpty = each.type === 'update' && Object.keys(changes).length === 0;
        // What goes with a request stays with it, or it would be sent by itself.
        if (each === mutation ? txid === null && !isEmpty : unnamed.has(mutation))
          unnamed.add(each);
        if (txid === null || isEmpty) continue;
        // The answer to an earlier try was lost. What that made may have streamed since, also to an
        // earlier page, and something newer after it, so it only shows over rows from before the
        // first try. For the same reason nothing waits for it to stream.
        const { id } = each.collection;
        const sentAt = (made === null ? firstPlaces[id] : places.get(id)) ?? null;
        const implied = each !== mutation && isImplied(each, mutation);
        taken.push({ mutation: { ...each, changes }, txid, sentAt, implied });
      }
      if (response.txid !== null) waits.push({ collections: sent.waitOn, txid: response.txid });
      if (response.tasksTxid !== undefined)
        waits.push({ collections: [tasksCollection], txid: response.tasksTxid });
      if (response.secondaryTagsTxid !== undefined)
        waits.push({ collections: [taskTagsCollection], txid: response.secondaryTagsTxid });
      if (columns.length > 0) refused.push({ mutation, columns });
    }
  } catch (error) {
    const isGivenUp = givenUp.has(transaction.id);
    const quiet = transaction.metadata.quiet === true || discarded.has(transaction.id) || isGivenUp;
    const failure = classifyWriteError(error, quiet);
    // Not tried again, and there is nothing left to note its failure in.
    const classified = isGivenUp ? new NonRetriableError('Discarded') : failure;
    // An unnamed one stays in a write that is tried again, or this page would show the row without it.
    // The server knows it from the last time.
    const isRetried = !(classified instanceof NonRetriableError);
    const done = new Set([...accepted].filter((each) => !isRetried || !unnamed.has(each)));
    const known = refused.filter(({ mutation }) => done.has(mutation));
    if (done.size > 0) await splitTaken(transaction, done, known, taken);
    if (classified instanceof BlockedError) {
      // Such as a hotel's sign-in page, or a proxy whose server restarts. Waiting helps there.
      const isThere = await isServerThere();
      updateSyncStatus({ offline: !isThere, ...(!isThere && { blocked: null }) });
      if (!isThere) throw new Error('Server unreachable');
      // What was sent directly is undone rather than tried again, so it holds nothing up.
      if (isQueued)
        noteBlocked(
          transaction.id,
          requests.slice(through).map(([mutation]) => mutation),
        );
      throw classified;
    }
    updateSyncStatus({ blocked: null });
    if (discarded.has(transaction.id) && !isRetried) {
      await dropDiscarded(transaction.id);
    } else if (classified instanceof NonRetriableError) {
      // Those without a request of their own were to go with one that did not get through.
      const left = mutations.map((mutation) => ({ mutation }));
      await leaveOutbox(transaction.id, left);
      settlePendingWrite(transaction.id);
    }
    throw classified;
  }
  // It got through before it could be.
  discarded.delete(transaction.id);
  updateSyncStatus({ offline: false, signedOut: false, blocked: null });
  // Now rather than once it streams back: if this page closed in between, the next one would send
  // it again, over anything newer. That page shows it instead.
  await leaveOutbox(transaction.id, refused, taken);
  settlePendingWrite(transaction.id);
  await Promise.all(
    waits.flatMap(({ collections, txid }) =>
      // The server has the write; a slow stream only delays the hand-over.
      collections.map((collection) =>
        collection.utils.awaitTxId(txid, SYNC_WAIT_MS).catch(() => false),
      ),
    ),
  );
  takenWrites.show(transaction.id);
}

/**
 * Takes what the server has of a write that failed out of it, and keeps that as taken. A retry
 * would send it once more, over anything newer, and a refusal of the rest would undo it here.
 */
async function splitTaken(
  { id, mutations }: { id: string; mutations: PendingMutation[] },
  accepted: ReadonlySet<PendingMutation>,
  refused: readonly Refusal[],
  taken: readonly TakenMutation[],
) {
  noteCorrected(refused.flatMap((refusal) => dropFromLater(id, refusal)));
  // One transaction may be named for several parts.
  const part = partOf(id, taken[0]?.mutation.globalKey);
  const kept = takenWrites.take(part, taken, false);
  // Shown under the write before it is taken out of it, so that it never leaves the screen.
  takenWrites.show(part);
  takeOut(id, mutations, accepted);
  if (!sentDirectly.has(id)) finished.noteChanged([id], true);
  // Also where nothing is kept on the device, or not what the outbox never had.
  if (!(await kept) || sentDirectly.has(id)) await finished.store([]);
}

/** Has the queued writes with these changes stored again, along with what is saved next. */
function noteCorrected(changes: readonly PendingMutation[]) {
  if (changes.length === 0) return;
  finished.noteChanged(
    queuedWrites()
      .filter((write) => hasAny(write, changes))
      .map(({ id }) => id),
  );
}

/** Takes these changes out of a write, where it is shown and in the outbox's own list of it. */
function takeOut(id: string, mutations: PendingMutation[], accepted: ReadonlySet<PendingMutation>) {
  const rows = new Set([...accepted].map(({ globalKey }) => globalKey));
  const states = new Set(mutations.map(({ collection }) => collection._state));
  const lists = new Set([mutations]);
  // One found in the outbox shows a list of its own.
  for (const state of states) lists.add(state.transactions.get(id)?.mutations ?? mutations);
  for (const list of lists)
    list.splice(0, list.length, ...list.filter(({ globalKey }) => !rows.has(globalKey)));
  const left = new Set(mutations.map(({ collection }) => collection._state));
  for (const state of states) {
    // Nothing would tell a collection with none of the write's rows left that it is done, and the
    // rows that stream would wait for it.
    if (!left.has(state)) state.transactions.delete(id);
    state.recomputeOptimisticState(true);
    if (state.pendingSyncedTransactions.length > 0) state.commitPendingTransactions();
  }
}

/** How far each of these changes' collections has been read before they are sent. */
async function placesOf(mutations: readonly PendingMutation[]) {
  const collections = new Set(mutations.map(({ collection }) => collection));
  const places = [...collections].map(async (collection) => {
    // Also of one that nothing has used yet.
    collection.startSyncImmediate();
    return [collection.id, await takenWrites.placeOf(collection.id)] as const;
  });
  return new Map(await Promise.all(places));
}

/** The transaction the server made a change in, or null when it had nothing to change. */
function txidOf(
  { collection }: PendingMutation,
  { collection: requested, type }: PendingMutation,
  { txid, tasksTxid, secondaryTagsTxid }: WriteResponse,
) {
  // The server says whether it changed a task's tags, or the tasks of a deleted one. The rows of
  // anything else that is deleted go in the same transaction.
  const isTag = requested.id === tagsCollection.id || requested.id === taskTagsCollection.id;
  if (type === 'delete' && !isTag) return txid;
  if (collection.id === taskTagsCollection.id) return secondaryTagsTxid ?? null;
  if (collection.id === tasksCollection.id && isTag) return tasksTxid ?? null;
  return txid;
}

/**
 * The fields the request for a change set on the server's row, as they show here, without the
 * `refused` ones. Of an insert, those that replace the ones of a row the server has already.
 */
function sentFields(
  mutation: PendingMutation,
  refused: readonly string[],
): Record<string, unknown> {
  const { collection, type, modified, changes } = mutation;
  if (type === 'delete') return {};
  // A reminder is saved whole, and the server works out `nextAt` from a new schedule as this page
  // did. Of the schedule it had, it keeps its own, which may have moved on since the change was made.
  if (collection.id === remindersCollection.id) {
    const isRescheduled = type === 'insert' || setsSchedule(changes);
    const sent = { ...changes, ...saveReminderSchema.parse(modified), nextAt: null };
    const { nextAt = modified.nextAt }: { nextAt?: unknown } = isRescheduled
      ? modified
      : serverRow(mutation);
    return {
      ...Object.fromEntries(Object.keys(sent).map((field) => [field, modified[field]])),
      nextAt,
    };
  }
  if (type === 'insert') return {};
  return Object.fromEntries(Object.entries(changes).filter(([field]) => !refused.includes(field)));
}

type WriteResponse = TagWriteResponse & { refused?: RefusedField[] };

/** A change the server refused, whole or in some of its columns. */
interface Refusal {
  mutation: PendingMutation;
  columns?: readonly string[];
}

/** The writes that this tab sends, as they are in memory. */
function queuedWrites(): OfflineTransaction[] {
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to them.
  const queue: OfflineTransaction[] = executor['scheduler'].getAllPendingTransactions();
  return [...new Set([...queue, ...storing])];
}

const hasAny = ({ mutations }: OfflineTransaction, changes: readonly PendingMutation[]) =>
  mutations.some((mutation) => changes.includes(mutation));

/** Writes as the outbox stores them, by key. */
function stored(writes: readonly OfflineTransaction[]) {
  if (writes.length === 0) return new Map<string, string>();
  // biome-ignore lint/complexity/useLiteralKeys: private, as above.
  const { serializer } = executor['outbox'] as unknown as {
    serializer: { serialize: (write: OfflineTransaction) => string };
  };
  return new Map(writes.map((write) => [queuedKey(write.id), serializer.serialize(write)]));
}

/**
 * Takes a write out of the outbox, and what the server refused of it out of the writes after it:
 * each holds the row as it was with the refused values. What the server has `taken` of it is kept
 * beside the outbox. All at once, so that a page that closes in between leaves an outbox that can
 * be sent as it is. What the device cannot do is done later. Those writes are still sent meanwhile,
 * and only a reload before that brings the refused values back.
 */
async function leaveOutbox(
  id: string,
  refused: readonly Refusal[],
  taken: readonly TakenMutation[] = [],
) {
  noteCorrected(refused.flatMap((refusal) => dropFromLater(id, refusal)));
  const isKept = taken.length > 0 && (await takenWrites.take(id, taken));
  // The outbox never had it, but can have those after it.
  if (sentDirectly.has(id)) await finished.store([]);
  // Also where nothing is kept on the device.
  else if (!isKept) await finished.finish([id]);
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
  const corrected = dropRefused(mutation, later, serverRow(mutation), columns);
  state.recomputeOptimisticState(true);
  return corrected;
}

/**
 * What the server has of a row, as far as this page knows: also what it has streamed that waits for
 * a write to be sent, and what the server took and has not streamed.
 */
function serverRow({ collection, key, globalKey }: PendingMutation): object {
  const { syncedData, pendingSyncedTransactions, transactions } = collection._state;
  const taken = transactions.get(overlayId(globalKey))?.mutations[0];
  const row = { ...syncedData.get(key), ...taken?.modified };
  for (const { operations } of pendingSyncedTransactions)
    for (const operation of operations)
      if ('value' in operation && operation.type !== 'delete' && operation.key === key)
        Object.assign(row, operation.value);
  // Newer than all of those.
  return Object.assign(row, taken?.changes);
}

/** All that the server has of a collection, as `serverRow` has one row. */
function serverRows({ id, _state }: WritableCollection): ReadonlyMap<string, object> {
  const rows = new Map<string, object>(
    [..._state.syncedData.entries()].map(([key, row]) => [String(key), row]),
  );
  const change = (key: unknown, isDeleted: boolean, values: object) => {
    if (isDeleted) rows.delete(String(key));
    else rows.set(String(key), { ...rows.get(String(key)), ...values });
  };
  const taken = takenWrites
    .shown()
    .flatMap(({ mutations }) => mutations)
    .filter(({ collection }) => collection.id === id);
  for (const { key, type, modified } of taken) change(key, type === 'delete', modified);
  for (const { operations } of _state.pendingSyncedTransactions)
    for (const operation of operations)
      if (operation.type === 'delete') rows.delete(String(operation.key));
      else change(operation.key, false, operation.value);
  // Newer than all of those.
  for (const { key, changes } of taken) if (rows.has(String(key))) change(key, false, changes);
  return rows;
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

/**
 * The change in the same write whose request has the server make this one too, or undefined when
 * it is sent by itself.
 */
function carriedBy(
  mutation: PendingMutation,
  mutations: readonly PendingMutation[],
): PendingMutation | undefined {
  const { collection, type } = mutation;
  const row = type === 'delete' ? mutation.original : mutation.modified;
  const find = (
    { id }: WritableCollection,
    key: string | null,
    ...types: PendingMutation['type'][]
  ) =>
    mutations.find(
      (other) =>
        other.collection.id === id && String(other.key) === key && types.includes(other.type),
    );
  switch (collection.id) {
    case statusesCollection.id: {
      const { projectId } = row as Status;
      // A new project's statuses are created with it, and purging a project removes them.
      if (type !== 'update') return find(projectsCollection, projectId, type);
      const changes = mutation.changes as Partial<Status>;
      if (changes.isDefault !== false || statusUpdateRequest(changes)) return undefined;
      return mutations.find(
        (other) =>
          other.collection.id === collection.id &&
          (other.changes as Partial<Status>).isDefault === true &&
          (other.modified as Status).projectId === projectId,
      );
    }
    case tagsCollection.id: {
      const { projectId, parentId } = row as Tag;
      return (
        find(projectsCollection, projectId, 'delete') ??
        (type === 'delete' ? find(tagsCollection, parentId, 'delete') : undefined)
      );
    }
    case taskTagsCollection.id: {
      // Creates carry initial secondaries. Branch deletion/purges derive cleanup on the server.
      const { taskId, tagId, projectId } = row as TaskTag;
      return (
        find(tagsCollection, tagId, 'delete') ??
        find(tasksCollection, taskId, 'insert', 'delete') ??
        find(projectsCollection, projectId, 'delete')
      );
    }
    case tasksCollection.id: {
      // Purging a task or project removes the subtasks and tasks under it on the server.
      const { projectId, parentId } = row as Task;
      if (type === 'delete')
        return (
          find(projectsCollection, projectId, 'delete') ?? find(tasksCollection, parentId, 'delete')
        );
      // A deleted branch clears current server assignments atomically.
      const cleared = Object.keys(mutation.changes).every((field) => field === 'primaryTagId');
      if (type !== 'update' || !cleared) return undefined;
      return find(tagsCollection, (mutation.original as Task).primaryTagId ?? null, 'delete');
    }
    case commentReactionsCollection.id:
      if (type !== 'delete') return undefined;
      return find(commentsCollection, (row as CommentReaction).commentId, 'delete');
    case commentReadsCollection.id:
    case notificationsCollection.id: {
      // One request marks all that a write reads. With notifications, the server advances comment
      // reads itself (ADR 0023).
      const first =
        mutations.find((other) => other.collection.id === notificationsCollection.id) ??
        mutations.find((other) => other.collection.id === collection.id);
      return first === mutation ? undefined : first;
    }
  }
}

/** The changes of a write that are sent, in order, each followed by those that go with it. */
function requestsOf(mutations: readonly PendingMutation[]) {
  const requests = new Map<PendingMutation, [PendingMutation, ...PendingMutation[]]>();
  for (const mutation of mutations)
    if (!carriedBy(mutation, mutations)) requests.set(mutation, [mutation]);
  for (const mutation of mutations) {
    let sent = carriedBy(mutation, mutations);
    for (let next = sent; next; next = carriedBy(next, mutations)) sent = next;
    if (sent) requests.get(sent)?.push(mutation);
  }
  return requests.values();
}

/**
 * Whether the server makes a change beside the one it was `sent`, and so may have found nothing to
 * change: comments read with notifications, and the flag another default status takes. Rows that go
 * with a deleted one are gone either way.
 */
const isImplied = ({ collection, type }: PendingMutation, sent: PendingMutation) =>
  (collection.id === commentReadsCollection.id &&
    sent.collection.id === notificationsCollection.id) ||
  (collection.id === statusesCollection.id && type === 'update');

/**
 * The API call for one mutation, or null when there is nothing to send. `mutations` is the
 * whole write, since some rows travel with another's request (`carriedBy`). Only a request whose late
 * copy changes nothing may have `signalFor`, by which it can be given up (ADR 0002).
 */
function send(
  mutation: PendingMutation,
  mutations: readonly PendingMutation[],
  idempotencyKey: string,
  metadata: Record<string, unknown> = {},
  signalFor?: SignalFor,
): Sent | null {
  const key = String(mutation.key);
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
        return sending(api.deleteWorkspace(key, signalFor), workspacesCollection);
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
      case 'insert':
        return sending(
          api.createStatus(createStatusSchema.parse(mutation.modified)),
          statusesCollection,
        );
      case 'update': {
        const body = statusUpdateRequest(mutation.changes as Partial<Status>);
        return body ? sending(api.updateStatus(key, body), statusesCollection) : null;
      }
      case 'delete':
        return sending(api.deleteStatus(key), statusesCollection);
    }
  }
  if (mutation.collection.id === tagsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        return sending(api.createTag(tagCreateRequest(mutation.modified as Tag)), tagsCollection);
      case 'update': {
        // The server derives the new position from the parent change on replay.
        const { position: _position, ...changes } = mutation.changes as Partial<Tag>;
        return sending(api.updateTag(key, updateTagSchema.parse(changes)), tagsCollection);
      }
      case 'delete':
        return sending(api.deleteTag(key, signalFor), tagsCollection);
    }
  }
  if (mutation.collection.id === taskTagsCollection.id) {
    const row = (mutation.type === 'delete' ? mutation.original : mutation.modified) as TaskTag;
    return sending(
      api
        .updateTask(
          row.taskId,
          {
            changeId: changeIdFor(idempotencyKey, key),
            changes: { secondaryTags: [{ tagId: row.tagId, present: mutation.type !== 'delete' }] },
          },
          signalFor,
        )
        .then(ownAnswer)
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
        const body = taskUpdateRequest(
          mutation.original as Task,
          mutation.modified as Task,
          mutation.changes as Partial<Task>,
          changeIdFor(idempotencyKey, key),
        );
        if (!body) return null;
        return sending(
          api
            .updateTask(key, body, signalFor)
            .then(ownAnswer)
            .then((response) => {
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
        return sending(api.deleteTaskRelation(key, signalFor), taskRelationsCollection);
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
        return sending(api.deleteComment(key, signalFor), commentsCollection);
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
      case 'delete':
        return sending(api.removeCommentReaction(key, signalFor), commentReactionsCollection);
    }
  }
  if (mutation.collection.id === attachmentsCollection.id) {
    switch (mutation.type) {
      case 'insert':
        // Files are announced beside the outbox, which their bytes could hold up (ADR 0025).
        break;
      case 'update':
        return sending(
          api.renameAttachment(key, updateAttachmentSchema.parse(mutation.changes)),
          attachmentsCollection,
        );
      case 'delete':
        return sending(api.removeAttachment(key), attachmentsCollection);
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
    // Every task a write marks goes in one request; rows are never deleted.
    const reads = mutations.filter(
      (other) => other.collection.id === commentReadsCollection.id && other.type !== 'delete',
    );
    return sending(
      api.markCommentReads(
        {
          reads: reads.map((read) => ({
            taskId: String(read.key),
            readAt: (read.modified as CommentRead).readAt,
          })),
        },
        signalFor,
      ),
      commentReadsCollection,
    );
  }
  if (mutation.collection.id === notificationsCollection.id) {
    // A device only marks rows read. One request carries the write: a catch-up's cutoff, or
    // every task it marks, through the time each was read up to (ADR 0023).
    const reads = mutations.filter(
      (other) => other.collection.id === notificationsCollection.id && other.type === 'update',
    );
    return sending(
      api.markNotificationsRead(
        notificationReadsRequest(
          reads.map((read) => ({
            taskId: String(read.key),
            readAt: (read.modified as TaskNotification).readAt,
          })),
          metadata.notificationCatchUp,
        ),
        signalFor,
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
  // The server answers other requests, so this says neither that it is away nor that it refused.
  if (error instanceof UnansweredError) return new Error('No answer');
  if (error instanceof NonRetriableError) return reject(error.message, quiet);
  if (error instanceof z.ZodError) return reject('Invalid change', quiet);
  if (error instanceof BlockedError) return error;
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
    if (!error.refused) return new BlockedError();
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

/** Something in front of the server refused a write, which says nothing about the write itself. */
class BlockedError extends Error {
  constructor() {
    super('Refused on the way to the server');
  }
}

/**
 * Every write route of every server names a transaction, or null. A sign-in page or a gateway that
 * answers with JSON of its own does not, and the server never saw the write.
 */
function ownAnswer<Answer extends WriteResponse>(answer: Answer): Answer {
  if ((answer as Partial<WriteResponse> | null)?.txid === undefined) throw new BlockedError();
  return answer;
}

/** Writes this tab sent without the outbox, which nothing sends again. */
const sentDirectly = new Set<string>();

/** Writes the user gave up on, which are dropped in place of their next try. */
const discarded = new Set<string>();

/** Writes that were lost with the outbox, as the account signed out. */
const givenUp = new Set<string>();

const changeNames: Record<keyof typeof writableCollections, string> = {
  workspaces: 'Workspace',
  projects: 'Project',
  statuses: 'Status',
  tasks: 'Task',
  comments: 'Comment on',
  commentReactions: 'Reaction on',
  attachments: 'File',
  tags: 'Tag',
  taskTags: 'Tags of',
  taskRelations: 'Relation of',
  reminders: 'Reminder for',
  commentReads: 'Read mark on',
  notifications: 'Read mark on',
};

/** What a write changes, for the user to tell which one it is. */
function changeLabel({ collection, type, original, modified }: PendingMutation) {
  const [name] = Object.entries(writableCollections).find(([, { id }]) => id === collection.id)!;
  const noun = changeNames[name as keyof typeof changeNames];
  const row = (type === 'delete' ? original : modified) as Partial<
    Record<'title' | 'name' | 'taskId' | 'sourceTaskId', string>
  >;
  const title =
    row.title ?? row.name ?? tasksCollection.get(row.taskId ?? row.sourceTaskId ?? '')?.title;
  return title ? `${noun} “${title}”` : noun.replace(/ \w+$/, '');
}

/** Notes the write that is held up, by the changes of it that are left to send. */
function noteBlocked(id: string, [first, ...others]: PendingMutation[]) {
  if (!first) return;
  const label = `${changeLabel(first)}${others.length > 0 ? ` and ${others.length} more` : ''}`;
  const { blocked } = getSyncStatus();
  if (blocked?.id !== id || blocked.label !== label) updateSyncStatus({ blocked: { id, label } });
}

/** What a discard takes along, for the question before it. */
export interface Dependants {
  /** The changes that cannot be without the discarded one. */
  changes: number;
  /** Those that can, but lose what they had of it, such as a status. */
  trimmed: number;
  /** The files that wait to be sent to a task or comment that will never be there. */
  files: number;
  /** Whether other changes wait, which are sent after it. */
  hasOthers: boolean;
}

type IsLost = DiscardPlan<PendingMutation>['isLost'];
/** The files that wait on this device, which `attachments.ts` keeps. */
interface WaitingFiles {
  count: (isLost: IsLost) => number;
  drop: (isLost: IsLost) => Promise<void>;
}
let waitingFiles: WaitingFiles | null = null;
/** The discards made as this page loaded, before that. */
const lostEarlier: IsLost[] = [];
export function keepsWaitingFiles(files: WaitingFiles) {
  waitingFiles = files;
  for (const isLost of lostEarlier.splice(0)) void dropFiles(isLost);
}
async function dropFiles(isLost: IsLost) {
  if (!waitingFiles) lostEarlier.push(isLost);
  await waitingFiles
    ?.drop(isLost)
    .catch((error) => console.warn('The files of a discarded change could not be removed', error));
}

/** What goes with a write if it is discarded now (`discardPlan.ts`), and the ones after it. */
function discardPlan(id: string) {
  const writes = queuedWrites();
  const at = writes.findIndex((write) => write.id === id);
  const later = writes.slice(at + 1).filter(({ mutations }) => mutations.length > 0);
  const collections = new Map(Object.values(writableCollections).map((each) => [each.id, each]));
  const plan = planDiscard<PendingMutation>({
    discarded: writes[at]?.mutations ?? [],
    later: later.map(({ mutations }) => mutations),
    rows: (collectionId) => {
      const collection = collections.get(collectionId);
      return collection ? serverRows(collection) : new Map();
    },
    carriedBy,
  });
  return { write: writes[at], later, ...plan };
}

/** What else is lost if a write is discarded, as far as its user would miss it. */
export function dependantsOf(id: string): Dependants {
  const { later, outcomes, isLost } = discardPlan(id);
  const asked = outcomes.filter((_, index) => later[index]?.metadata?.quiet !== true);
  return {
    changes: asked.filter((outcome) => outcome === 'gone').length,
    trimmed: asked.filter((outcome) => outcome === 'less').length,
    files: waitingFiles?.count(isLost) ?? 0,
    hasOthers: asked.some((outcome) => outcome !== 'gone'),
  };
}

/** The discards that the device has yet to keep. Each settles, whether or not it could. */
const discarding = new Map<string, Promise<void>>();

/** The discards that are being made. */
const dropping = new Map<string, Promise<void>>();

/**
 * Takes a discarded write out of the outbox, with what the server would refuse without it, and out
 * of what stays of the writes after it. All at once, as `leaveOutbox` does.
 */
function dropDiscarded(id: string) {
  let drop = dropping.get(id);
  if (!drop) {
    drop = dropNow(id);
    dropping.set(id, drop);
    // It can be tried again.
    drop.catch(() => dropping.delete(id));
  }
  return drop;
}

async function dropNow(id: string) {
  // While they are only counted, nobody has agreed to lose them.
  if (mayNotSend(true)) await untilSignOutMark(() => !mayNotSend(true));
  const { write, later, dropped, corrected, isLost } = discardPlan(id);
  if (!write) return;
  const changed = later.filter(({ mutations }) =>
    mutations.some((mutation) => dropped.has(mutation) || corrected.has(mutation)),
  );
  for (const [mutation, correction] of corrected) Object.assign(mutation, correction);
  const states = new Set([...corrected.keys()].map(({ collection }) => collection._state));
  takeOut(id, write.mutations, new Set(write.mutations));
  for (const { id: other, mutations } of changed)
    takeOut(other, mutations, new Set(mutations.filter((mutation) => dropped.has(mutation))));
  for (const state of states) state.recomputeOptimisticState(true);
  const gone = [id, ...changed.filter(({ mutations }) => !mutations.length).map((each) => each.id)];
  for (const each of gone) {
    // Still in line, where nothing is left of them to send.
    discarded.add(each);
    settlePendingWrite(each);
  }
  if (getSyncStatus().blocked?.id === id) updateSyncStatus({ blocked: null });
  finished.noteChanged(
    changed.filter(({ mutations }) => mutations.length > 0).map((each) => each.id),
  );
  // If the page closes before the device can, the next one discards it again (`isDiscarded`).
  await finished.finish(gone);
  await dropFiles(isLost);
}

const isDiscarded = ({ metadata }: Pick<OfflineTransaction, 'metadata'>) =>
  metadata?.discarded === true;

/**
 * Sees to it that a write stays discarded when the page closes: by a note stored with it, or if there
 * is no room for that, by taking it out now. Rejects if the device can do neither.
 */
async function makeDiscardLast(write: OfflineTransaction) {
  const { id } = write;
  const metadata: Record<string, unknown> = Object.assign(write.metadata ?? {}, {
    discarded: true,
  });
  write.metadata = metadata;
  try {
    // Not stored without what the server has of it while an older one may be sent again.
    if (finished.isLess(id)) throw new Error('The device still has it whole.');
    await Promise.all([...stored([write])].map(([key, value]) => outboxStorage.set(key, value)));
    return;
  } catch (error) {
    console.warn('A discard could not be stored', error);
  }
  try {
    // While they are only counted, nobody has agreed to lose them.
    if (mayNotSend(true)) await untilSignOutMark(() => !mayNotSend(true));
    await finished.takeOut(id);
  } catch (error) {
    delete metadata.discarded;
    // A try that failed meanwhile may have stored it with the note.
    void finished.store([id]);
    throw error;
  }
}

/**
 * Drops a change that something in front of the server keeps refusing, and undoes it here with what
 * cannot be without it, so that the others are sent. Also when its last try failed in another way
 * than the user was told of. One that gets through after all before then stays: `saved`. Rejects when
 * the next page would send it all the same, as the device cannot store anything: then it stays blocked.
 */
export async function discardBlockedWrite(id: string): Promise<'discarded' | 'saved'> {
  const outcome = () => (discarded.has(id) ? 'discarded' : 'saved');
  const write = queuedWrites().find((each) => each.id === id);
  if (!write || isSettledWrite(id)) return outcome();
  // From here on, so that a refusal of the try under way is no news.
  discarded.add(id);
  const lasting = makeDiscardLast(write).catch(async (error) => {
    // The server may have taken or refused it meanwhile, which settles it too.
    await dropping.get(id);
    if (isSettledWrite(id)) return;
    discarded.delete(id);
    throw error;
  });
  discarding.set(
    id,
    lasting.catch(() => {}).then(() => void discarding.delete(id)),
  );
  await lasting;
  // It may take until the try under way ends. A page that closes before then leaves it to the next.
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to learn that a try is over.
  const trying = executor['executor']?.executeAll().catch(() => {});
  await Promise.race([trying, untilSettled(id)]);
  // Without a connection there was none, and it can have failed as any other.
  if (!isSettledWrite(id)) await dropDiscarded(id);
  else await dropping.get(id);
  sendAgain().catch(() => {});
  return outcome();
}

const untilSettled = (id: string) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (!isSettledWrite(id)) return;
      stop();
      resolve();
    };
    const stop = subscribeToSyncStatus(check);
    check();
  });

/** Sends what waits, after a try that is under way, which can end in another wait. */
async function sendAgain() {
  // biome-ignore lint/complexity/useLiteralKeys: private, and the only way to send before the wait is over.
  const sender = executor['executor'];
  // One that found the outbox gone has set no time for its next try either.
  await sender?.executeAll().catch(() => {});
  sender?.resetRetryDelays();
  await sender?.executeAll();
}

/** The write that the outbox tried last. */
let lastTried: string | undefined;

const NOT_SENT: ReturnType<typeof watchWritesSent> = { now: () => false, beforeBack: () => false };
/** Whether the outbox's last try has sent the change it is at, and had when the server was last back. */
let hasSent = NOT_SENT;

/** Has the outbox try once more after the try under way, if that fails and this `isNeeded` then. */
async function tryOnceMore(isNeeded = () => true) {
  // biome-ignore lint/complexity/useLiteralKeys: private, as above.
  const sender = executor['executor'];
  const [trying] = queuedWrites();
  // Also after one that found the outbox gone, as above.
  await sender?.executeAll().catch(() => {});
  // The ones after it are first sent once it is through, to a server that is back.
  if (queuedWrites()[0]?.id !== trying?.id || !isNeeded()) return;
  sender?.resetRetryDelays();
  await sender?.executeAll();
}

/** Calls off the request that the outbox waits for, and has the change sent again. */
function giveUp(id: string, abort: () => void) {
  // Not while it is held, or it would wait here although this try may get through. Nor once it is
  // discarded: it would be dropped in place of its next try, and this one could then bring it back.
  if (mayNotSend(true) || discarded.has(id)) return;
  // First, since it waits for the try that this ends. The outbox's own wait can be a minute long.
  tryOnceMore().catch(() => {});
  abort();
}

function reject(reason: string, quiet: boolean) {
  if (!quiet) reportUnsaved(reason);
  return new NonRetriableError(reason);
}

function reportUnsaved(reason: string) {
  toast.error('A change could not be saved', { description: reason });
}

/** Whether the outbox is trying a change, rather than waiting for its next try. */
// biome-ignore lint/complexity/useLiteralKeys: private, and the only way to learn of it.
const isTrying = () => Boolean(executor['executor']?.getRunningCount());

// What a try has sent as the server comes back may have left before that, and fail. A change whose
// own check found the server back has yet to leave, and needs no second try. Nor does the one that
// the detector starts, so this comes before it.
onServerBack(() => {
  if (isTrying() && hasSent.beforeBack()) tryOnceMore().catch(() => {});
});
const onlineDetector = createOnlineDetector();
// The same when the connection or the app comes back, which the outbox itself hears of only between
// tries. A try asks whether the server is there before its request and after a refusal, for ten seconds
// at most each. If the return comes before the request, that failing is what needs another try. This
// comes before the outbox listens, or it would take the try that a return starts for one under way. Not
// when only the server is back, which the one above limits.
onlineDetector.onConnection(() => {
  if (!onlineDetector.isConnected() || !isTrying()) return;
  const hadLeft = hasSent.now();
  tryOnceMore(() => hadLeft || !hasSent.now()).catch(() => {});
});
// The account stays after all, or its sign-out failed: what was held goes at once.
if (user)
  onMarkChange(user.id, () => {
    if (!mayNotSend(true)) onlineDetector.wakeOutbox();
  });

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
    addPendingWrite(id, { again: true });
  }
}

/**
 * The outbox: writes are stored on the device before they are sent, and sent in order,
 * retrying until the server has them. Only one tab per user keeps the outbox, and the next in
 * line takes it over when that one closes, or as soon as it has something to write after that;
 * the others send their writes straight away and need a connection.
 */
const leader = OutboxLeader.isSupported()
  ? new OutboxLeader(outboxName(user?.id ?? ''))
  : undefined;
const executor = startOfflineExecutor({
  collections: writableCollections,
  mutationFns: { push: pushWrites },
  storage: outboxStorage,
  // Without Web Locks the executor falls back to electing a leader over a BroadcastChannel.
  leaderElection: leader,
  onlineDetector,
  beforeRetry: (queued) => {
    countRestoredWrites(queued);
    for (const write of queued) if (isDiscarded(write)) discarded.add(write.id);
    return orderQueuedWrites(queued);
  },
  onLeadershipChange: (isLeader) => {
    updateSyncStatus({ sharedTab: !isLeader });
    // The tab that has the outbox now cannot tell what is done, and sends that again.
    if (!isLeader) finished.forget();
  },
});

/** The reading of what the outbox already held, until it is done. */
let reading: Promise<void> | null = null;
/** Whether the last reading failed, so that what the outbox holds is still to be sent. */
let unread = false;
// biome-ignore lint/complexity/useLiteralKeys: private, as below.
const readQueue = executor['loadAndReplayTransactions'].bind(executor);
function readOutbox() {
  unread = false;
  keepTrying(executor, finished);
  // What the server has goes first, since the oldest of the others is sent as soon as it is read.
  const read = restoreTaken()
    .then(readQueue)
    .then(showInOrder)
    .then(keepTaken)
    .then(() => {
      // A page before this one closed as they were discarded. Not only once there is a connection.
      for (const write of queuedWrites()) if (isDiscarded(write)) void dropDiscarded(write.id);
    })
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

/**
 * Shows what the server has taken, before anyone can edit the rows from before that. So it waits
 * for the device however long that takes to give the rows; if the server answers and the device
 * does not, the page has them from there. With neither, the page opens without rows to edit, and
 * shows these if the device answers after all. One it cannot decide on is left for the next page.
 */
function restoreTaken() {
  const restoring = takenWrites
    .restore(() => void keepTaken(), FOREVER)
    // The app starts without them, as it does without its database.
    .catch((error) => console.warn('What the server has taken could not be read', error));
  return database ? database.whileAnswering(restoring) : restoring;
}

/**
 * Has the queued writes keep what the server has taken, or took before they were read, in the same
 * rows. They are stored so as well: the next page may find that change saved and only them left,
 * and would show the row as they had it.
 */
async function keepTaken() {
  const corrected: PendingMutation[] = [];
  for (const { mutations } of takenWrites.shown()) {
    for (const mutation of mutations) {
      const state = mutation.collection._state;
      const later = [...state.transactions.values()]
        .filter(({ id }) => id !== overlayId(mutation.globalKey))
        .filter((write) => write.state === 'pending' || write.state === 'persisting')
        .flatMap((write) => write.mutations)
        .filter(({ globalKey }) => globalKey === mutation.globalKey);
      if (mutation.type === 'delete') hideDeleted(later.filter(needsRow), [mutation]);
      else corrected.push(...keepUnder(mutation.changes, later));
      state.recomputeOptimisticState(true);
    }
  }
  noteCorrected(corrected);
  await finished.store([]);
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
executor['persistTransaction'] = async (queued: OfflineTransaction) => {
  await persistAfterOlder(queued);
  noteStored(queued.id);
};

/** Stores a write made after the tab with the outbox closed, once this tab has the outbox. */
async function persistTakingOver(queued: OfflineTransaction) {
  // What the closed tab left goes first. Sent after this write, it would undo it.
  await leader?.takeOver();
  if (executor.isOfflineEnabled) {
    await persistAfterOlder(queued, true);
    return noteStored(queued.id);
  }
  // Another tab had the outbox first.
  const { id, mutations, metadata, idempotencyKey } = queued;
  await pushWrites({ transaction: { id, mutations, metadata: metadata ?? {} }, idempotencyKey });
  executor.resolveTransaction(id, undefined);
}

const updateConnection = () => updateSyncStatus({ offline: !onlineDetector.isConnected() });
updateConnection();
window.addEventListener('offline', updateConnection);
onlineDetector.onConnection(() => {
  updateConnection();
  if (onlineDetector.isConnected()) tryAgainSoon();
});
// Also when the server is back, which says nothing about the connection: the device is offline until
// a change or a table gets through, and a table that does must not hurry one that keeps failing.
onlineDetector.subscribe(() => {
  if (unread) void readOutbox();
});

// Restores the writes an earlier visit left in the outbox, so they show until they sync.
await executor.waitForInit();
// A tab without the outbox shows what the server has taken too.
if (!executor.isOfflineEnabled) await restoreTaken();
// A tab without the outbox counts them too, though the tab that has it sends them. Not what that is done
// with, which it leaves in the outbox only if the device cannot take it out.
const doneElsewhere = await finishedWrites(outboxName(user?.id ?? ''));
for (const queued of await executor.peekOutbox().catch(() => [])) {
  if (doneElsewhere.has(queued.id)) continue;
  restoredWrites.add(queued.id);
  addPendingWrite(queued.id, { elsewhere: !executor.isOfflineEnabled });
}
if (user) void followElsewhere(user.id);

/**
 * Stops counting the writes another tab sends once they have left the outbox, as they do when the
 * server has them or they are dropped. Counts those it queues meanwhile, so that this tab does not
 * seem done before the outbox is empty. Read from the outbox rather than told by that tab, which
 * may close before it tells or run an older version. Ends early if this tab takes the outbox over,
 * since it then sends them itself. Goes on while that tab has some that are done but still there: if it
 * closes, the next one has to send them again.
 */
async function followElsewhere(userId: string) {
  let areLeft = doneElsewhere.size > 0;
  while (getPendingWriteIdsElsewhere().length > 0 || (areLeft && !executor.isOfflineEnabled)) {
    await new Promise((resolve) => setTimeout(resolve, ELSEWHERE_CHECK_MS));
    if (document.hidden) continue;
    areLeft = (await finishedWrites(outboxName(userId))).size > 0;
    // One that cannot be read may still hold them all.
    const queued = await queuedWriteIds(userId).catch(() => null);
    // Those of a tab that took the outbox over meanwhile are its own.
    if (!queued || executor.isOfflineEnabled) continue;
    const held = new Set(queued);
    for (const id of held) {
      restoredWrites.add(id);
      addPendingWrite(id, { elsewhere: true, again: true });
    }
    for (const id of getPendingWriteIdsElsewhere()) if (!held.has(id)) settlePendingWrite(id);
  }
}

/** Writes that would be lost with the page: nothing has stored them yet, nor has the server them. */
const unstored = new Set<string>();
let onAllStored = () => {};
function noteStored(id: string) {
  unstored.delete(id);
  if (unstored.size === 0) onAllStored();
}
// A sign-out counts what waits once each tab has stored what it was saving.
if (user)
  void tellWhenHeld(user.id, async () => {
    await filesStored();
    if (unstored.size === 0) return;
    await new Promise<void>((resolve) => {
      onAllStored = resolve;
    });
  }).catch(() => {});

/** Why this device could not keep a write that the server did not refuse. */
function unsentReason(id: string, error: unknown) {
  // By how it was sent, not by which tab has the outbox now: this one may have taken it over since.
  if (!sentDirectly.has(id)) return 'It could not be stored on this device.';
  return error instanceof BlockedError
    ? 'Something between this device and your server refused it.'
    : 'Throw is open in another tab, and only that tab can save changes offline.';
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
  if (mayNotSave()) {
    const reason = 'This account is signing out. Changes cannot be saved.';
    if (!quiet) reportUnsaved(reason);
    throw new Error(reason);
  }
  const places: Record<string, LogPosition> = {};
  const options = {
    mutationFnName: 'push',
    autoCommit: false,
    metadata: { quiet, places, ...(notificationCatchUp && { notificationCatchUp }) },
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
  untried.add(transaction.id);
  unstored.add(transaction.id);
  for (const { collection } of transaction.mutations) {
    const { position } = shapeLogs.of(collection.id);
    if (position) places[collection.id] = position;
  }
  const settle = () => {
    noteStored(transaction.id);
    settlePendingWrite(transaction.id);
  };
  offline.commit().then(settle, (error: unknown) => {
    settle();
    // `pushWrites` reports the changes the server refused. Anything else failed on the
    // device: in a tab without the outbox, a write that could not be sent straight away.
    if (!(error instanceof NonRetriableError) && !quiet)
      reportUnsaved(unsentReason(transaction.id, error));
  });
  return transaction;
}

/**
 * Signs out of this device: forgets writes that have not synced and deletes the device's
 * copy of the user's data. The page must reload afterwards. Rejects, with all but the database
 * gone, while another tab has that open. Stops once the sign-out no longer `goesOn`, for which the
 * caller has just asked.
 */
export async function clearLocalData(goesOn: GoesOn) {
  finished.forget();
  // One that cannot be read is still deleted below.
  await executor.clearOutbox().catch(() => {});
  executor.dispose();
  try {
    if (await goesOn()) await database?.destroy(goesOn);
  } finally {
    if (await goesOn()) {
      if (user) deleteOutbox(user.id);
      clearCommentDrafts();
      clearDescriptionDrafts();
    }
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

const onCovered = (listener: () => void) => takenWrites.onCovered(listener);

/** Whether a change that an earlier page sent still shows over a task, whose row may be newer. */
export function useTasksCovered() {
  return useSyncExternalStore(onCovered, () => takenWrites.isCovered(tasksCollection.id));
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
  const entryRows = useSameRows(entries.data ?? emptyActivity);
  const commentRows = useSameRows(comments.data ?? emptyComments);
  return {
    timeline: useMemo(() => taskTimeline(entryRows, commentRows), [entryRows, commentRows]),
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
  return { tags: useSameRows(data ?? emptyTags), isLoading };
}
/** Every tag of the user's projects, for the workspace board's cards. */
export function useAllTags() {
  const { data, isLoading } = useLiveQuery((q) => q.from({ tag: tagsCollection }));
  return { tags: useSameRows(data ?? emptyTags), isLoading };
}

/** Every secondary tag assignment, for board cards and search. */
export function useAllTaskTags() {
  const { data, isLoading } = useLiveQuery((q) => q.from({ assignment: taskTagsCollection }));
  return { taskTags: useSameRows(data ?? emptyTaskTags), isLoading };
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
  return useSameRows(data ?? emptyTaskTags);
}

export function useTaskTags(taskId: string) {
  const { data, isLoading } = useLiveQuery(
    (q) =>
      q
        .from({ assignment: taskTagsCollection })
        .where(({ assignment }) => eq(assignment.taskId, taskId)),
    [taskId],
  );
  return { taskTags: useSameRows(data ?? emptyTaskTags), isLoading };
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

const emptyAttachments: Attachment[] = [];

/** The rows of one task's files, those of its comments included. */
export function useAttachmentRows(taskId: string) {
  const { data = emptyAttachments, isLoading } = useLiveQuery(
    (q) =>
      q
        .from({ attachment: attachmentsCollection })
        .where(({ attachment }) => eq(attachment.taskId, taskId)),
    [taskId],
  );
  return { rows: useSteadyRows(data, taskId), isLoading };
}

/** A file's row as the server last streamed it, without what this device has changed since. */
export const syncedAttachment = (id: string) => attachmentsCollection._state.syncedData.get(id);

/** Calls back when rows of files come, change or go. Returns how to stop. */
export function watchAttachmentRows(listener: () => void) {
  // Without the option, it leaves out the removal of rows from before it.
  const subscription = attachmentsCollection.subscribeChanges(listener, {
    includeInitialState: false,
  });
  return () => subscription.unsubscribe();
}

/**
 * Whether the server has a file's task and comment yet. `queued` while the outbox still has to
 * create one, and `unknown` when only the server can tell: it may have it though it has not
 * streamed, or have lost it, and another tab may be sending it.
 */
export async function placeOfParent(taskId: string, commentId: string | null) {
  const missing = [
    { collection: tasksCollection, id: taskId },
    ...(commentId ? [{ collection: commentsCollection, id: commentId }] : []),
  ].flatMap(({ collection, id }) => (collection._state.syncedData.has(id) ? [] : [id]));
  if (missing.length === 0) return 'there';
  const isCreate = ({ type, key }: PendingMutation) =>
    type === 'insert' && missing.includes(String(key));
  const done = await finishedWrites(outboxName(user?.id ?? ''));
  const queued = (await executor.peekOutbox()).filter((write) => !done.has(write.id));
  return queued.some(({ mutations }) => mutations.some(isCreate)) ? 'queued' : 'unknown';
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
  const notYet = () =>
    new Error('Changes are still being saved. Wait a moment and try reloading again.');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(notYet()), 10_000);
  });
  await Promise.race([filesStored(), late]).finally(() => clearTimeout(timer));
  const unstored = () => getPendingWriteIds().filter((id) => !restoredWrites.has(id));
  while (unstored().length) {
    const queued = new Set((await executor.peekOutbox()).map((write) => write.id));
    if (unstored().every((id) => queued.has(id))) return;
    if (Date.now() >= deadline) {
      throw notYet();
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

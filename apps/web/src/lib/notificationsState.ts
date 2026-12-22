import { isTaskTrashed, type Project, type Task, type TaskNotification } from '@throw/shared';
import { useEffect, useMemo } from 'react';
import { api } from './api';
import {
  commentReadsCollection,
  notificationsCollection,
  signedInUserId,
  useNotifications,
  useProjects,
  useTaskNotification,
  useTasks,
  write,
} from './collections';
import { commentsSeenKey, readCommentsSeen, withTaskSeen } from './commentsSeen';
import {
  commentReadsSupported,
  notificationsSupported,
  useNotificationsSupport,
} from './compatibility';
import { currentNotificationSettings } from './notificationSettings';
import { writePreference } from './storage';
import { getSyncStatus, useSyncStatus } from './syncStatus';
import type { NotificationCatchUp } from './writeRequests';

/**
 * The signed-in user's activity notifications on this device (ADR 0023): which are unread,
 * counts by workspace and project, and marking them read through the outbox. Opening a task
 * reads its notification (`useAutoClearNotification`); its comments are read only by showing
 * them (`commentReads.ts`), unless the user asked for notification reads to read them too.
 */

type Times = Pick<TaskNotification, 'lastEventAt' | 'readAt'>;

const time = (value: string) => Date.parse(value);

/** The server's rule: unread until read through its latest event. */
export function isUnread({ lastEventAt, readAt }: Times) {
  return readAt === null || time(lastEventAt) > time(readAt);
}

/**
 * Leaves out notifications whose task, parent or project is in the trash: nothing on screen
 * leads to them. A task not on the device yet still counts.
 */
export function visibleNotifications(
  rows: readonly TaskNotification[],
  tasks: ReadonlyMap<string, Pick<Task, 'deletedAt' | 'parentId'>>,
  projects: ReadonlyMap<string, Pick<Project, 'deletedAt'>>,
) {
  return rows.filter((row) => {
    const task = tasks.get(row.taskId);
    if (!task) return !projects.get(row.projectId)?.deletedAt;
    const parent = task.parentId ? tasks.get(task.parentId) : null;
    return !isTaskTrashed(task, parent, projects.get(row.projectId));
  });
}

export type NotificationScope = { workspaceId: string; projectId?: string };

const inScope = (row: TaskNotification, { workspaceId, projectId }: NotificationScope) =>
  row.workspaceId === workspaceId && (projectId === undefined || row.projectId === projectId);

/** A scope's unread notifications, the latest event first. */
export function unreadIn(rows: readonly TaskNotification[], scope: NotificationScope) {
  return rows
    .filter((row) => inScope(row, scope) && isUnread(row))
    .sort((a, b) => time(b.lastEventAt) - time(a.lastEventAt) || b.taskId.localeCompare(a.taskId));
}

/** How many tasks have unread notifications, in all and in each workspace and project. */
export function unreadCounts(rows: readonly TaskNotification[]) {
  const byWorkspace = new Map<string, number>();
  const byProject = new Map<string, number>();
  let total = 0;
  for (const row of rows) {
    if (!isUnread(row)) continue;
    total += 1;
    byWorkspace.set(row.workspaceId, (byWorkspace.get(row.workspaceId) ?? 0) + 1);
    byProject.set(row.projectId, (byProject.get(row.projectId) ?? 0) + 1);
  }
  return { total, byWorkspace, byProject };
}

/** The user's notifications outside the trash, kept current. */
export function useVisibleNotifications() {
  const rows = useNotifications();
  const { tasks } = useTasks();
  const { projects } = useProjects();
  return useMemo(
    () =>
      rows.length === 0
        ? rows
        : visibleNotifications(
            rows,
            new Map(tasks.map((task) => [task.id, task])),
            new Map(projects.map((project) => [project.id, project])),
          ),
    [rows, tasks, projects],
  );
}

/** A workspace's (or one project's) unread notifications, the latest first. */
export function useUnreadNotifications(workspaceId: string, projectId?: string) {
  const rows = useVisibleNotifications();
  return useMemo(() => unreadIn(rows, { workspaceId, projectId }), [rows, workspaceId, projectId]);
}

/** Unread counts in all, by workspace and by project. */
export function useUnreadNotificationCounts() {
  const rows = useVisibleNotifications();
  return useMemo(() => unreadCounts(rows), [rows]);
}

/** Whether a task has activity the user has not read. */
export function useTaskHasUnreadNotification(taskId: string) {
  const row = useTaskNotification(taskId);
  return row !== undefined && isUnread(row);
}

/**
 * Reads tasks' comments up to `at` on this device, and (where the server keeps read state) in
 * the synced record, as the server does when notification reads carry comment reads with them.
 * The synced rows travel with the notification request; the server writes them itself.
 */
function readCommentsWith(reads: readonly { taskId: string; workspaceId: string; at: string }[]) {
  const key = commentsSeenKey(signedInUserId);
  if (key) {
    const stored = readCommentsSeen(key);
    let seen = stored ?? { since: Date.now(), tasks: {} };
    for (const { taskId, at } of reads) seen = withTaskSeen(seen, taskId, time(at));
    if (seen !== stored) writePreference(key, seen);
  }
  if (!signedInUserId || !commentReadsSupported()) return;
  for (const { taskId, workspaceId, at } of reads) {
    const existing = commentReadsCollection.get(taskId);
    if (!existing) {
      commentReadsCollection.insert({ taskId, workspaceId, userId: signedInUserId, readAt: at });
    } else if (time(existing.readAt) < time(at)) {
      commentReadsCollection.update(taskId, (draft) => {
        draft.readAt = at;
      });
    }
  }
}

type MarkOptions = {
  /** For reads the user did not ask for, such as opening a task: failures stay silent. */
  quiet?: boolean;
};

const iso = (value: string | Date) => new Date(value).toISOString();

/**
 * Marks a task's notification read through `readAt`, its latest event by default. A later
 * event keeps it unread. Its comments are read too only when the user chose that in Settings.
 */
export function markNotificationRead(
  taskId: string,
  readAt?: string | Date,
  { quiet = false }: MarkOptions = {},
) {
  if (!notificationsSupported()) return;
  const row = notificationsCollection.get(taskId);
  if (!row) return;
  const at = iso(readAt ?? row.lastEventAt);
  if (Number.isNaN(time(at)) || (row.readAt !== null && time(row.readAt) >= time(at))) return;
  const withComments = currentNotificationSettings().markCommentsReadOnNotificationRead;
  return write(
    () => {
      notificationsCollection.update(taskId, (draft) => {
        draft.readAt = at;
      });
      if (withComments) readCommentsWith([{ taskId, workspaceId: row.workspaceId, at }]);
    },
    { quiet },
  );
}

/**
 * Catches up a workspace, or one of its projects: every task with an unread notification from
 * before `before` is read through its own latest event, here at once and on the server through
 * the cutoff, which also covers tasks this device has not received yet. A later event keeps a
 * task unread.
 *
 * Without `before`, the cutoff is the newest event this device has received, a server time: the
 * device's own clock may run fast, and a write replayed later would then read activity that
 * arrived after the user caught up. With nothing to mark here, the cutoff is sent straight away
 * for rows still on their way, or not at all offline.
 */
export function markAllNotificationsRead(
  workspaceId: string,
  projectId?: string,
  before?: string | Date,
  { quiet = false }: MarkOptions = {},
) {
  if (!notificationsSupported()) return;
  const all = [...notificationsCollection.values()];
  const through =
    before === undefined
      ? Math.max(Number.NEGATIVE_INFINITY, ...all.map((row) => time(row.lastEventAt)))
      : time(iso(before));
  if (!Number.isFinite(through)) return;
  const catchUp: NotificationCatchUp = {
    workspaceId,
    ...(projectId === undefined ? {} : { projectId }),
    before: new Date(through).toISOString(),
  };
  const rows = all.filter(
    (row) =>
      inScope(row, { workspaceId, projectId }) && isUnread(row) && time(row.lastEventAt) <= through,
  );
  if (rows.length === 0) {
    if (!getSyncStatus().offline)
      api.markNotificationsRead(catchUp).catch(() => {
        // Nothing here was unread; rows on their way stay unread until the next catch-up.
      });
    return;
  }
  const withComments = currentNotificationSettings().markCommentsReadOnNotificationRead;
  return write(
    () => {
      for (const row of rows) {
        notificationsCollection.update(row.taskId, (draft) => {
          draft.readAt = row.lastEventAt;
        });
      }
      if (withComments)
        readCommentsWith(
          rows.map((row) => ({
            taskId: row.taskId,
            workspaceId: row.workspaceId,
            at: row.lastEventAt,
          })),
        );
    },
    { quiet, notificationCatchUp: catchUp },
  );
}

/**
 * Reads a task's notification while it is the open task, anywhere: the desktop pane, a phone's
 * task screen or either board. Activity that arrives while it stays open is read as it comes;
 * a screen still mounted under another task's, or leaving, reads nothing.
 */
export function useAutoClearNotification(taskId: string, open: boolean) {
  const row = useTaskNotification(taskId);
  const supported = useNotificationsSupport();
  const { offline, sharedTab, signedOut } = useSyncStatus();
  // Offline, only the tab holding the outbox can keep a write.
  const canWrite = !signedOut && (!offline || !sharedTab);
  const through = row && isUnread(row) ? row.lastEventAt : null;
  useEffect(() => {
    if (!open || !supported || !canWrite || through === null) return;
    try {
      markNotificationRead(taskId, through, { quiet: true });
    } catch {
      // A read mark is passive; the next visit tries again.
    }
  }, [open, supported, canWrite, taskId, through]);
}

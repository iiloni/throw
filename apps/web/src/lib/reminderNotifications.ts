import type { Task } from '@throw/shared';
import { switchAccount } from './accounts';
import { getAccounts, getSignedInUser } from './auth';
import { whenTaskSynced } from './collections';
import { notificationPath } from './notifications';
import { onNotificationOpen, syncPush, takeNotificationLaunch } from './push';
import { syncReminderSettings } from './reminderSettings';

/** How long a tapped reminder waits for its task to reach a device that has not synced it. */
const TASK_WAIT_MS = 30_000;

/**
 * Opens tasks from tapped reminder (ADR 0021) and activity (ADR 0023) notifications: from the
 * service worker's message to an open window, or from the address a new window was started with.
 * One for another account signed in here switches to it first. An activity notification about a
 * comment opens its task at that comment. Returns a cleanup.
 */
export function watchReminderNotifications(openTask: (task: Task, commentId?: string) => void) {
  const current = getSignedInUser()?.id;
  const show = (taskId: string, userId?: string, commentId?: string) => {
    if (userId && userId !== current) {
      if (getAccounts().some(({ user }) => user.id === userId))
        switchAccount(userId, notificationPath(taskId, userId, commentId));
      return;
    }
    whenTaskSynced(taskId, (task) => openTask(task, commentId), TASK_WAIT_MS);
  };
  const stop = onNotificationOpen(show);
  const launch = takeNotificationLaunch();
  if (launch) show(launch.taskId, launch.userId, launch.commentId);
  return stop;
}

/**
 * Keeps this device's part of reminders current: the browser's push subscription at launch,
 * and the device's zone, quick times and snooze length at launch and on each return to the app.
 */
export function watchReminderSettings() {
  void syncPush();
  const user = getSignedInUser();
  if (!user) return () => {};
  const sync = () => {
    if (document.visibilityState === 'visible') void syncReminderSettings(user.id);
  };
  sync();
  document.addEventListener('visibilitychange', sync);
  return () => document.removeEventListener('visibilitychange', sync);
}

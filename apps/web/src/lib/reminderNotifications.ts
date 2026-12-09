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
 * Opens tasks from tapped reminder notifications (ADR 0021): from the service worker's message
 * to an open window, or from the address a new window was started with. A reminder for another
 * account signed in here switches to it first. Returns a cleanup.
 */
export function watchReminderNotifications(openTask: (task: Task) => void) {
  const current = getSignedInUser()?.id;
  const show = (taskId: string, userId?: string) => {
    if (userId && userId !== current) {
      if (getAccounts().some(({ user }) => user.id === userId))
        switchAccount(userId, notificationPath(taskId, userId));
      return;
    }
    whenTaskSynced(taskId, openTask, TASK_WAIT_MS);
  };
  const stop = onNotificationOpen(show);
  const launch = takeNotificationLaunch();
  if (launch) show(launch.taskId, launch.userId);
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

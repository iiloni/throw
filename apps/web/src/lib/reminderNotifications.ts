import type { Task } from '@throw/shared';
import { switchAccount } from './accounts';
import { getAccounts, getSignedInUser } from './auth';
import { tasksCollection } from './collections';
import { notificationPath } from './notifications';
import { onNotificationOpen, syncPush, takeNotificationLaunch } from './push';
import { syncReminderSettings } from './reminderSettings';

/** How long a tapped reminder waits for its task to reach a device that has not synced it. */
const TASK_WAIT_MS = 30_000;

/** Calls `open` with the task once this device has it, or gives up after a while. */
function whenTask(taskId: string, open: (task: Task) => void) {
  const found = tasksCollection.get(taskId);
  if (found) {
    open(found);
    return;
  }
  let done = false;
  const finish = () => {
    done = true;
    clearTimeout(timer);
    subscription.unsubscribe();
  };
  const subscription = tasksCollection.subscribeChanges(() => {
    const task = tasksCollection.get(taskId);
    if (done || !task) return;
    finish();
    open(task);
  });
  const timer = setTimeout(finish, TASK_WAIT_MS);
}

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
    whenTask(taskId, openTask);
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

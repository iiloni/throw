/**
 * What the service worker and the app say to each other about reminder notifications
 * (ADR 0021). Shared with `sw.ts`, so it imports nothing the worker cannot load.
 */

/** What the service worker tells a window when a reminder's notification is tapped. */
export const OPEN_TASK_MESSAGE = 'THROW_OPEN_TASK';
/** What the service worker asks windows to find the one showing a reminder's account. */
export const WHICH_ACCOUNT_MESSAGE = 'THROW_WHICH_ACCOUNT';
/** The search parameters a notification opens a new window with. */
export const NOTIFICATION_TASK_PARAM = 'reminder';
export const NOTIFICATION_ACCOUNT_PARAM = 'account';

export type ShownNotification = {
  title: string;
  body: string;
  taskId: string | null;
  userId: string | null;
};

/**
 * A push message as a notification. Anything unreadable still shows a notification: iOS
 * withdraws push from an app that shows nothing for a message.
 */
export function readPushMessage(data: unknown): ShownNotification {
  const field = (name: string) => {
    const value =
      data && typeof data === 'object' ? (data as Record<string, unknown>)[name] : undefined;
    return typeof value === 'string' && value ? value : null;
  };
  return {
    title: field('title') ?? 'Throw',
    body: field('body') ?? '',
    taskId: field('taskId'),
    userId: field('userId'),
  };
}

/** The address a tapped notification opens when no window of the app can show it. */
export function notificationPath(taskId: unknown, userId: unknown) {
  if (typeof taskId !== 'string') return '/';
  const params = new URLSearchParams({ [NOTIFICATION_TASK_PARAM]: taskId });
  if (typeof userId === 'string') params.set(NOTIFICATION_ACCOUNT_PARAM, userId);
  return `/?${params}`;
}

/** Windows at sign-in, setup or an app's consent do not run the app that opens tasks. */
export const isOutsideApp = (pathname: string) =>
  /^(\/u\/\d+)?\/(login|setup|oauth)\b/.test(pathname);

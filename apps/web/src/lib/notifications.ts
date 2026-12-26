/**
 * What the service worker and the app say to each other about reminder (ADR 0021) and activity
 * (ADR 0023) notifications. Shared with `sw.ts`, so it imports nothing the worker cannot load.
 */

import { type AppIcon, appIconBase, appIconChoices, isAppIcon } from './appIconChannels';

/** What the service worker tells a window when a reminder's notification is tapped. */
export const OPEN_TASK_MESSAGE = 'THROW_OPEN_TASK';
/** What the service worker asks windows to find the one showing a reminder's account. */
export const WHICH_ACCOUNT_MESSAGE = 'THROW_WHICH_ACCOUNT';
/** The search parameters a notification opens a new window with. */
export const NOTIFICATION_TASK_PARAM = 'reminder';
export const NOTIFICATION_ACCOUNT_PARAM = 'account';
export const NOTIFICATION_COMMENT_PARAM = 'comment';

export type ShownNotification = {
  title: string;
  body: string;
  taskId: string | null;
  userId: string | null;
  /** The comment an activity notification is about, opened in its task. */
  commentId: string | null;
  /** What the notification replaces: the last one for its task, or for its reader's task. */
  tag: string;
};

// Activity tags name their reader, so one account's notifications never replace another's.
const ACTIVITY_TAG = /^throw-activity:[^:]+:[^:]+$/;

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
  const taskId = field('taskId');
  const activity = field('type') === 'activity';
  const tag = field('tag');
  return {
    title: field('title') ?? 'Throw',
    body: field('body') ?? '',
    taskId,
    userId: field('userId'),
    commentId: activity ? field('commentId') : null,
    // A reminder that rings again replaces its last notification; so does a task's activity.
    tag: activity && tag && ACTIVITY_TAG.test(tag) ? tag : (taskId ?? 'throw'),
  };
}

/** The address a tapped notification opens when no window of the app can show it. */
export function notificationPath(taskId: unknown, userId: unknown, commentId?: unknown) {
  if (typeof taskId !== 'string') return '/';
  const params = new URLSearchParams({ [NOTIFICATION_TASK_PARAM]: taskId });
  if (typeof userId === 'string') params.set(NOTIFICATION_ACCOUNT_PARAM, userId);
  if (typeof commentId === 'string') params.set(NOTIFICATION_COMMENT_PARAM, commentId);
  return `/?${params}`;
}

/** Windows at sign-in, setup, a share or an app's consent do not run the app that opens tasks. */
export const isOutsideApp = (pathname: string) =>
  /^(\/u\/\d+)?\/(login|setup|share|oauth)\b/.test(pathname);

// The page's app icon choice lives in local storage, which a service worker cannot read, so
// the page keeps a copy where the worker can find it (THR-256).
const NOTIFICATION_ICON_CACHE = 'throw-notification-icon';
const NOTIFICATION_ICON_KEY = '/__throw/notification-icon';

/** Tells the service worker which app icon this device chose for its notifications. */
export async function rememberNotificationIcon(icon: AppIcon) {
  try {
    const cache = await caches.open(NOTIFICATION_ICON_CACHE);
    await cache.put(NOTIFICATION_ICON_KEY, new Response(icon));
  } catch {
    // No Cache API (an insecure origin, a private window): notifications keep the build's icon.
  }
}

/** The app icon the page last chose, as `rememberNotificationIcon` kept it; null if none. */
export async function rememberedNotificationIcon(): Promise<AppIcon | null> {
  try {
    const cache = await caches.open(NOTIFICATION_ICON_CACHE);
    const icon = await (await cache.match(NOTIFICATION_ICON_KEY))?.text();
    return isAppIcon(icon) ? icon : null;
  } catch {
    return null;
  }
}

/**
 * The precached artwork a notification shows for a chosen icon: the build's own when none was
 * chosen or the build may not wear it, as the page's own choices go (`appIconChoices`).
 */
export function notificationIconUrl(
  precachedUrls: readonly string[],
  chosen: AppIcon | null,
  channel: AppIcon,
) {
  const icon = chosen && appIconChoices(channel).includes(chosen) ? chosen : channel;
  // The precache lists paths relative to the worker, which sits at the root.
  const find = (wanted: AppIcon) => {
    const path = `${appIconBase(wanted)}/pwa-192x192.png`.slice(1);
    return precachedUrls.find((url) => url.replace(/^\//, '') === path);
  };
  return find(icon) ?? find(channel);
}

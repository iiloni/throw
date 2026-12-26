/// <reference lib="webworker" />
import { clientsClaim } from 'workbox-core';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import {
  isOutsideApp,
  notificationIconUrl,
  notificationPath,
  OPEN_TASK_MESSAGE,
  readPushMessage,
  rememberedNotificationIcon,
  type ShownNotification,
  WHICH_ACCOUNT_MESSAGE,
} from './lib/notifications';
import { captureWebShare } from './lib/shareInbox';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: { url: string; revision: string | null }[];
};

// Activate only after a page has saved its work and the user accepts its update.
self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting();
});

/** Not in TypeScript's types, nor in every browser. */
type RoutingEvent = ExtendableEvent & {
  addRoutes?: (rules: { condition: { urlPattern: string }; source: 'network' }[]) => Promise<void>;
};

// What the page asks of the server goes past the worker, which has no answer to it. To let a new
// build take over, Chromium stops the old worker. A request that reaches it in that moment starts
// it again, and the new one then waits for good (`reloadForWebUpdate`).
self.addEventListener('install', (event: RoutingEvent) => {
  const routes = event.addRoutes?.(
    ['/api/*', '/build.json'].map((urlPattern) => ({
      condition: { urlPattern },
      source: 'network' as const,
    })),
  );
  // Without them the app still opens offline, so a browser that turns them down installs it too.
  if (routes) event.waitUntil(routes.catch(() => {}));
});
clientsClaim();
cleanupOutdatedCaches();
const precached = self.__WB_MANIFEST;
precacheAndRoute(precached);
registerRoute(
  new NavigationRoute(createHandlerBoundToURL('/index.html'), { denylist: [/^\/api\//] }),
);

// The installed app's share target (ADR 0026, `share_target` in vite.config.ts). The page it
// opens says no more than which share it was: what was sent stays out of addresses and history.
registerRoute(
  ({ url }) => url.origin === self.location.origin && url.pathname === '/share',
  async ({ request, event }) => {
    const share = await request
      .formData()
      .then(captureWebShare)
      .catch(() => ({ error: 'storage' }) as const);
    // Its files are stored behind the page, which would otherwise stay blank meanwhile.
    if ('stored' in share) event.waitUntil(share.stored.catch(() => {}));
    const search = 'id' in share ? `id=${share.id}` : `error=${share.error}`;
    // 303, so that reloading the page does not share again.
    return Response.redirect(new URL(`/share?${search}`, self.location.origin).href, 303);
  },
  'POST',
);

// Reminders (ADR 0021) and activity (ADR 0023) arrive as Web Push messages from the server.
const precachedUrls = precached.map((entry) => (typeof entry === 'string' ? entry : entry.url));

self.addEventListener('push', (event) => {
  let data: unknown = null;
  try {
    data = event.data?.json();
  } catch {
    // Not ours, or not JSON; a notification still shows (see `readPushMessage`).
  }
  event.waitUntil(showNotification(readPushMessage(data)));
});

async function showNotification({
  title,
  body,
  taskId,
  userId,
  commentId,
  tag,
}: ShownNotification) {
  // The icon the device chose in Settings → General, read at each push so a change applies
  // to the next notification without updating the worker.
  const chosen = await rememberedNotificationIcon();
  // `renotify` is in browsers but not yet in TypeScript's types.
  const options: NotificationOptions & { renotify: boolean } = {
    body,
    icon: notificationIconUrl(precachedUrls, chosen, import.meta.env.THROW_CHANNEL),
    // A reminder that rings again, or a task's newer activity, replaces the last notification
    // instead of stacking.
    tag,
    // And alerts again when it does, which a replaced notification otherwise would not.
    renotify: true,
    // Whose task it is: the browser may be signed in to several accounts (ADR 0016).
    data: { taskId, userId, commentId },
  };
  await self.registration.showNotification(title, options);
}

/**
 * The window showing an account, when several are open: tabs can show different accounts
 * (ADR 0016), and a reminder is best opened where its account already is.
 */
async function windowShowing(windows: readonly WindowClient[], userId: string) {
  const answers = await Promise.all(
    windows.map(
      (client) =>
        new Promise<WindowClient | null>((resolve) => {
          const channel = new MessageChannel();
          // A page still loading, or from before it could answer, says nothing.
          const timer = setTimeout(() => resolve(null), 300);
          channel.port1.onmessage = (message) => {
            clearTimeout(timer);
            resolve(message.data === userId ? client : null);
          };
          client.postMessage({ type: WHICH_ACCOUNT_MESSAGE }, [channel.port2]);
        }),
    ),
  );
  return answers.find((client) => client !== null) ?? null;
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const taskId: unknown = event.notification.data?.taskId;
  const userId: unknown = event.notification.data?.userId;
  const commentId: unknown = event.notification.data?.commentId;
  const path = notificationPath(taskId, userId, commentId);
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const outside = (client: WindowClient) => isOutsideApp(new URL(client.url).pathname);
      const inside = windows.filter((client) => !outside(client));
      const showing =
        typeof userId === 'string' && inside.length > 1
          ? await windowShowing(inside, userId).catch(() => null)
          : null;
      const open = showing ?? inside[0] ?? windows[0];
      if (!open) {
        await self.clients.openWindow(path);
        return;
      }
      await open.focus();
      if (outside(open)) {
        await open.navigate(path).catch(() => self.clients.openWindow(path));
        return;
      }
      // Navigating would reload the app; the app opens the task itself.
      if (typeof taskId === 'string') {
        open.postMessage({
          type: OPEN_TASK_MESSAGE,
          taskId,
          userId,
          commentId: typeof commentId === 'string' ? commentId : null,
        });
      }
    })(),
  );
});

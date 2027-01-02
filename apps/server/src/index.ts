import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { createApp, isFileUpload } from './app';
import { startAttachmentCleanup } from './attachments/cleanup';
import { UPLOAD_TIMEOUT_MS } from './attachments/storage';
import { isBusy, isRestoring, startBackupSchedule } from './backups/service';
import { env } from './env';
import { appContentSecurityPolicy, securityHeaders } from './lib/securityHeaders';
import { onStopSignal, requestStopper } from './lib/shutdown';
import { closeSlowRequests } from './lib/slowRequests';
import { startLinkPreviewWorker } from './linkPreviews';
import { pruneExpiredTickets } from './mcpOauth/tokens';
import { startNotificationPruner } from './notifications/prune';
import { startActivityPush } from './notifications/push';
import { startReminderSchedule } from './reminders/scheduler';
import { startWebhookWorker } from './webhooks/worker';

// Until any work starts there is nothing to wait for.
let stop = async () => {};
onStopSignal(() => stop());

const webDist = env.WEB_DIST_DIR;
const indexHtml = webDist ? await readFile(join(webDist, 'index.html'), 'utf8') : null;

const app = new Hono()
  .use(
    securityHeaders({
      app: indexHtml ? appContentSecurityPolicy(indexHtml) : null,
      https: env.BETTER_AUTH_URL.startsWith('https:'),
    }),
  )
  .route('/', createApp());

if (webDist && indexHtml !== null) {
  app.use('/*', async (c, next) => {
    if (c.req.path === '/sw.js' || c.req.path === '/build.json') {
      c.header('Cache-Control', 'no-store');
    } else if (!c.req.path.startsWith('/assets/')) {
      c.header('Cache-Control', 'no-cache');
    }
    await next();
  });
  // The installed app's service worker answers this. An app that lost its worker gets here instead,
  // with nothing to keep the share in (ADR 0026).
  app.post('/share', (c) => c.redirect('/share?error=storage', 303));
  app.use('/*', serveStatic({ root: webDist }));
  // Client-side routes fall back to the SPA shell.
  app.get('*', (c) => (c.req.path.startsWith('/api/') ? c.notFound() : c.html(indexHtml)));
}

// Sends the activity pushes each write queues as it commits (ADR 0023).
const activityPush = startActivityPush();
// Listening before the first request, so no write commits a push with nobody to send it. Nothing below
// waits, so that no signal comes between the start of any work and the `stop` that ends it.
await activityPush.ready;

const backupSchedule = startBackupSchedule();
let pruning = false;
const ticketCleanup = setInterval(async () => {
  if (pruning || isBusy()) return;
  pruning = true;
  try {
    await pruneExpiredTickets();
  } catch {
    console.error('Could not prune expired OAuth tickets.');
  } finally {
    pruning = false;
  }
}, 60_000).unref();
const reminderSchedule = startReminderSchedule();
const notificationPruner = startNotificationPruner();
const attachmentCleanup = startAttachmentCleanup();
const webhookWorker = startWebhookWorker({ paused: isRestoring });
// Picks up previews a previous run left pending, then each one a write adds.
const linkPreviewWorker = startLinkPreviewWorker({ paused: isRestoring });

const serverOptions = {
  // Node has one such limit for a whole server, so `closeSlowRequests` keeps its usual five
  // minutes for everything but files.
  requestTimeout: UPLOAD_TIMEOUT_MS,
  // Longer than a proxy in front keeps an idle connection: 2 minutes in Caddy, 90 seconds in Traefik and
  // 60 in nginx by default. After Node's 5 seconds, a proxy could send a request just as the server closed
  // the connection. It can't know whether a POST arrived, so it answers 502 instead of sending it again.
  keepAliveTimeout: 3 * 60 * 1000,
};
const server = serve({ fetch: app.fetch, port: env.PORT, serverOptions }, (info) => {
  console.log(`Throw server listening on http://localhost:${info.port}`);
});
closeSlowRequests(server, { except: isFileUpload });

// A device asks for its changes again, and such a request stays open for up to 20 seconds.
const stopRequests = requestStopper(server, { cut: (path) => path.startsWith('/api/shapes/') });

stop = async () => {
  clearInterval(ticketCleanup);
  backupSchedule.startNoMore();
  await Promise.allSettled([
    // These find what is left to do in the database at the next start, also what the last requests
    // add. So they begin nothing more, and what they have begun has all of the time: a reminder that
    // is moved on already only rings now, and a webhook delivery that is cut off is sent again after
    // two minutes. Link previews are not waited for.
    reminderSchedule.stop(),
    webhookWorker.stop(),
    linkPreviewWorker.stop(),
    notificationPruner.stop(),
    attachmentCleanup.stop(),
    // The last writes still hand over their pushes, which are kept nowhere, and one of the last
    // requests can start a backup or restore.
    stopRequests().then(() => Promise.allSettled([activityPush.stop(), backupSchedule.stop()])),
  ]);
};

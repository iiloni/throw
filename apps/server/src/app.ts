import { getConnInfo } from '@hono/node-server/conninfo';
import {
  API_PROTOCOL_HEADER,
  GITHUB_WEBHOOK_PATH,
  INVITE_HEADER,
  SUPPORTED_API_PROTOCOLS,
} from '@throw/shared';
import { type Context, Hono } from 'hono';
import { cors } from 'hono/cors';
import { storageProblem, UPLOAD_TIMEOUT_MS } from './attachments/storage';
import { maxAttachmentBytes } from './attachments/writes';
import { auth } from './auth';
import { isRestoring } from './backups/service';
import type { AppEnv } from './context';
import { env, NATIVE_APP_ORIGINS } from './env';
import { githubSecretKey } from './github/config';
import { githubReceiver } from './github/receive';
import { githubReceiverStore } from './github/store';
import { bodyLimit, discardUnread } from './lib/bodyLimit';
import { CLIENT_IP_HEADER, clientIp, proxyList } from './lib/clientIp';
import { markAnswer, requireCompatibleProtocol } from './lib/protocol';
import { requestLogger } from './lib/requestLogger';
import { mcpEndpoint } from './mcp/http';
import { oauthManagement } from './mcpOauth/management';
import { publicOauth } from './mcpOauth/public';
import { adminRoutes } from './routes/admin';
import { agentRoutes } from './routes/agents';
import { attachmentContentRoutes, attachmentRoutes } from './routes/attachments';
import { backupDownloadRoutes } from './routes/backups';
import { commentReactionRoutes } from './routes/commentReactions';
import { commentReadRoutes } from './routes/commentReads';
import { commentRoutes } from './routes/comments';
import { githubRoutes } from './routes/github';
import { linkPreviewAssetRoutes, linkPreviewRoutes } from './routes/linkPreviews';
import { mcpTokenRoutes } from './routes/mcpTokens';
import { notificationRoutes } from './routes/notifications';
import { projectRoutes } from './routes/projects';
import { pushRoutes } from './routes/push';
import { reminderRoutes } from './routes/reminders';
import { shapeRoutes } from './routes/shapes';
import { statusRoutes } from './routes/statuses';
import { tagRoutes } from './routes/tags';
import { taskRelationRoutes } from './routes/taskRelations';
import { taskRoutes } from './routes/tasks';
import { updateRoutes } from './routes/updates';
import { webhookRoutes } from './routes/webhooks';
import { workspaceRoutes } from './routes/workspaces';

/** JSON bodies are read into memory whole. */
export const MAX_JSON_BODY_BYTES = 1024 * 1024;

const jsonBodyLimit = bodyLimit(MAX_JSON_BODY_BYTES);

/** Files are streamed to disk, with limits of their own. */
export const isFileUpload = (path: string) =>
  path === '/api/admin/backups/upload' || /^\/api\/attachments\/[^/]+\/content$/.test(path);

const trustedProxies = proxyList(env.TRUSTED_PROXIES);

function clientAddress(c: Context) {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    // No socket: a request made in a test.
  }
  return clientIp(peer, c.req.header('x-forwarded-for'), trustedProxies);
}

/** Better Auth trusts only the client address read from the connection and trusted proxies. */
function withClientIp(c: Context) {
  const headers = new Headers(c.req.raw.headers);
  const ip = clientAddress(c);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return new Request(c.req.raw, { headers });
}

export function createApp() {
  const app = new Hono<AppEnv>();

  if (env.NODE_ENV !== 'test') app.use(requestLogger);

  const appCors = cors({
    origin: [...NATIVE_APP_ORIGINS, ...env.TRUSTED_ORIGINS],
    credentials: true,
    allowHeaders: ['Content-Type', 'Authorization', API_PROTOCOL_HEADER, INVITE_HEADER],
    exposeHeaders: [
      'set-auth-token',
      'electric-offset',
      'electric-handle',
      'electric-schema',
      'electric-cursor',
      'electric-up-to-date',
      'Retry-After',
      API_PROTOCOL_HEADER,
    ],
  });
  app.use('/api/*', (c, next) =>
    c.req.path === '/api/mcp' || c.req.path.startsWith('/api/oauth/') ? next() : appCors(c, next),
  );

  app.use('/api/*', markAnswer);

  // Ahead of every refusal, so a device sending a large file reads why it was refused rather
  // than a broken connection, which it would answer by sending it all again.
  app.use(
    '/api/attachments/:id/content',
    discardUnread(() => ({ bytes: maxAttachmentBytes(), ms: UPLOAD_TIMEOUT_MS })),
  );
  app.use('/api/*', async (c, next) => {
    if (isRestoring() && c.req.path !== '/api/health') {
      c.header('Retry-After', '3');
      return c.json({ error: 'The server is restoring a backup.' }, 503);
    }
    await next();
  });
  app.route('/', publicOauth(clientAddress));
  app.all('/api/mcp', mcpEndpoint(clientAddress, jsonBodyLimit));
  // GitHub sends no session or protocol header, and signs a body it may make up to 25 MB.
  app.route(
    GITHUB_WEBHOOK_PATH,
    githubReceiver({ store: githubReceiverStore, key: githubSecretKey }),
  );
  app.route('/api/admin/backups', backupDownloadRoutes);
  // Images for `<img>` tags, which send no protocol header or session (ADR 0020).
  app.route('/api/link-previews/assets', linkPreviewAssetRoutes);
  // Attached files, likewise, with a ticket in the link (ADR 0025).
  app.route('/api/attachments', attachmentContentRoutes);
  app.use('/api/*', requireCompatibleProtocol);
  app.use('/api/*', (c, next) => (isFileUpload(c.req.path) ? next() : jsonBodyLimit(c, next)));

  app.get('/api/compatibility', async (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json({
      ...SUPPORTED_API_PROTOCOLS,
      taskSize: true,
      statusColor: true,
      githubTaskLinks: true,
      githubReleases: true,
      adminUsers: true,
      mcpOauth: true,
      workflowInstructions: true,
      mcpInstructionWrites: true,
      mcpSettingWrites: true,
      commentReactions: true,
      customProjectIcons: true,
      commentReplies: true,
      agentAccess: true,
      multiAgentTokens: true,
      linkPreviews: true,
      reminders: true,
      commentReads: true,
      notifications: true,
      attachments: (await storageProblem()) === null,
      attachmentSync: true,
    });
  });

  app.on(['GET', 'POST'], '/api/auth/*', (c) => auth.handler(withClientIp(c)));

  app.use('/api/*', async (c, next) => {
    const result = await auth.api.getSession({ headers: c.req.raw.headers });
    c.set('user', result?.user ?? null);
    c.set('session', result?.session ?? null);
    await next();
  });

  const api = app
    .basePath('/api')
    .get('/health', (c) => c.json({ ok: true }))
    .route('/updates', updateRoutes)
    .route('/admin', adminRoutes)
    .route('/mcp-oauth', oauthManagement)
    .route('/mcp-tokens', mcpTokenRoutes)
    .route('/agents', agentRoutes)
    .route('/webhooks', webhookRoutes)
    .route('/integrations/github', githubRoutes)
    .route('/workspaces', workspaceRoutes)
    .route('/projects', projectRoutes)
    .route('/statuses', statusRoutes)
    .route('/tasks', taskRoutes)
    .route('/comments', commentRoutes)
    .route('/attachments', attachmentRoutes)
    .route('/comment-reactions', commentReactionRoutes)
    .route('/comment-reads', commentReadRoutes)
    .route('/notifications', notificationRoutes)
    .route('/reminders', reminderRoutes)
    .route('/push', pushRoutes)
    .route('/tags', tagRoutes)
    .route('/task-relations', taskRelationRoutes)
    .route('/link-previews', linkPreviewRoutes)
    .route('/shapes', shapeRoutes);

  return api;
}

export type AppType = ReturnType<typeof createApp>;

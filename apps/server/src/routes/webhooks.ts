import { zValidator } from '@hono/zod-validator';
import {
  type AgentChange,
  compareStatuses,
  createWebhookSchema,
  setWebhookQuietModeSchema,
  updateWebhookSchema,
  type Webhook,
  webhookQueuedSchema,
  webhookQuietModeQuerySchema,
  webhookQuietModeSchema,
  webhookResponseSchema,
  webhookSecretResponseSchema,
  webhooksResponseSchema,
  webhookTestResponseSchema,
} from '@throw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { agentProjectScopes, agents, projects, statuses, webhooks, workspaces } from '../db/schema';
import { agentChangesOf, changedSince, undoable } from '../lib/agentChanges';
import { requireUser } from '../lib/requireUser';
import { isMember, memberWorkspaces } from '../lib/workspaces';
import { webhookPolicy, webhookSecretKey } from '../webhooks/config';
import { buildPayload } from '../webhooks/enqueue';
import { checkWebhookUrl } from '../webhooks/policy';
import { queuedDeliveries } from '../webhooks/queued';
import { quietModeState, setQuietMode } from '../webhooks/quietMode';
import { sendWebhook } from '../webhooks/send';
import { decryptSecret, encryptSecret, newWebhookSecret } from '../webhooks/signing';
import {
  activeProject,
  checkAgent,
  checkStatuses,
  existingStatuses,
  updateWebhook,
} from '../webhooks/update';
import { recordOutcome } from '../webhooks/worker';

type Row = typeof webhooks.$inferSelect;

/**
 * Metadata only: the secret is shown when it is made and never again. `existing`: the statuses
 * that still exist, as a deleted one leaves a webhook's status filter. `changes`: what agents
 * changed about it.
 */
function metadata(row: Row, existing?: ReadonlySet<string>, changes: AgentChange[] = []): Webhook {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    projectId: row.projectId,
    name: row.name,
    url: row.url,
    ignoreTokenWrites: row.ignoreTokenWrites,
    enabled: row.enabled,
    quietWindowSeconds: row.quietWindowSeconds,
    mentionAgentId: row.mentionAgentId,
    agentTrigger: row.agentTrigger,
    changeTypes: row.changeTypes,
    statusIds:
      row.statusIds && existing ? row.statusIds.filter((id) => existing.has(id)) : row.statusIds,
    ignoreIntegrationWrites: row.ignoreIntegrationWrites,
    createdAt: row.createdAt.toISOString(),
    lastDeliveryAt: row.lastDeliveryAt?.toISOString() ?? null,
    lastDeliveryStatus: row.lastDeliveryStatus ?? null,
    lastResponseStatus: row.lastResponseStatus ?? null,
    lastError: row.lastError ?? null,
    agentChanges: changes,
  };
}

/** A webhook as the app keeps it, read again after a change of its own. */
async function described(row: Row) {
  const [existing, changes] = await Promise.all([
    existingStatuses(db, row),
    agentChangesOf(db, row.userId, 'webhook', [row.id]),
  ]);
  return metadata(row, existing, changes.get(row.id));
}

const ownWebhook = (userId: string, id: string) =>
  db
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
    .then(([row]) => row);

const idParam = zValidator('param', z.object({ id: z.uuid() }));

export const webhookRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .use(requireUser)
  .get('/', async (c) => {
    const userId = c.get('user')!.id;
    const [rows, reachable, active, own, boardStatuses] = await Promise.all([
      db
        .select()
        .from(webhooks)
        .where(eq(webhooks.userId, userId))
        .orderBy(webhooks.createdAt, webhooks.id),
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(inArray(workspaces.id, memberWorkspaces(db, userId)))
        .orderBy(workspaces.name, workspaces.id),
      db
        .select({
          id: projects.id,
          workspaceId: projects.workspaceId,
          name: projects.name,
          key: projects.key,
        })
        .from(projects)
        .where(
          and(
            inArray(projects.workspaceId, memberWorkspaces(db, userId)),
            isNull(projects.deletedAt),
          ),
        )
        .orderBy(projects.position, projects.id),
      db
        .select({
          id: agents.id,
          workspaceId: agents.workspaceId,
          name: agents.name,
          paused: agents.paused,
          projectScope: agents.projectScope,
        })
        .from(agents)
        .where(
          and(eq(agents.userId, userId), inArray(agents.workspaceId, memberWorkspaces(db, userId))),
        )
        .orderBy(agents.name, agents.id),
      db
        .select({
          id: statuses.id,
          projectId: statuses.projectId,
          name: statuses.name,
          category: statuses.category,
          position: statuses.position,
        })
        .from(statuses)
        .where(inArray(statuses.workspaceId, memberWorkspaces(db, userId))),
    ]);
    const changes = await agentChangesOf(
      db,
      userId,
      'webhook',
      rows.map(({ id }) => id),
    );
    boardStatuses.sort(compareStatuses);
    const existing = new Set(boardStatuses.map(({ id }) => id));
    const selected = own.filter(({ projectScope }) => projectScope === 'selected');
    const scopes = selected.length
      ? await db
          .select({ agentId: agentProjectScopes.agentId, projectId: agentProjectScopes.projectId })
          .from(agentProjectScopes)
          .where(
            inArray(
              agentProjectScopes.agentId,
              selected.map(({ id }) => id),
            ),
          )
          .orderBy(agentProjectScopes.projectId)
      : [];
    return c.json(
      webhooksResponseSchema.parse({
        webhooks: rows.map((row) => metadata(row, existing, changes.get(row.id))),
        quietWindow: true,
        mentionTargets: true,
        agentTriggers: true,
        filters: true,
        workspaces: reachable.map((workspace) => ({
          ...workspace,
          projects: active
            .filter((project) => project.workspaceId === workspace.id)
            .map(({ id, name, key }) => ({
              id,
              name,
              key,
              statuses: boardStatuses
                .filter((status) => status.projectId === id)
                .map(({ id, name, category }) => ({ id, name, category })),
            })),
          agents: own
            .filter((agent) => agent.workspaceId === workspace.id)
            .map(({ id, name, paused, projectScope }) => ({
              id,
              name,
              paused,
              projectIds:
                projectScope === 'all'
                  ? null
                  : scopes.filter((scope) => scope.agentId === id).map((scope) => scope.projectId),
            })),
        })),
      }),
    );
  })
  /** The user's quiet mode in a workspace (ADR 0015). Someone outside it gets 404. */
  .get('/quiet-mode', zValidator('query', webhookQuietModeQuerySchema), async (c) => {
    const userId = c.get('user')!.id;
    const { workspaceId } = c.req.valid('query');
    if (!(await isMember(db, userId, workspaceId)))
      return c.json({ error: 'Workspace not found' }, 404);
    return c.json(webhookQuietModeSchema.parse(await quietModeState(db, { userId, workspaceId })));
  })
  /**
   * What the user's webhooks in a workspace have waiting to send (THR-253), for the quiet mode
   * toggle's preview. Someone outside it gets 404, as does a server from before.
   */
  .get('/quiet-mode/queued', zValidator('query', webhookQuietModeQuerySchema), async (c) => {
    const userId = c.get('user')!.id;
    const { workspaceId } = c.req.valid('query');
    if (!(await isMember(db, userId, workspaceId)))
      return c.json({ error: 'Workspace not found' }, 404);
    return c.json(webhookQueuedSchema.parse(await queuedDeliveries(db, { userId, workspaceId })));
  })
  /** Pauses the user's webhooks in a workspace, or ends the pause and sends what waited. */
  .put('/quiet-mode', zValidator('json', setWebhookQuietModeSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { workspaceId, quiet } = c.req.valid('json');
    const state = await db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(eq(workspaces.id, workspaceId), inArray(workspaces.id, memberWorkspaces(tx, userId))),
        )
        .for('key share');
      if (!workspace) return null;
      await setQuietMode(tx, { userId, workspaceId }, quiet);
      return quietModeState(tx, { userId, workspaceId });
    });
    if (!state) return c.json({ error: 'Workspace not found' }, 404);
    return c.json(webhookQuietModeSchema.parse(state));
  })
  .post('/', zValidator('json', createWebhookSchema), async (c) => {
    const userId = c.get('user')!.id;
    const body = c.req.valid('json');
    const url = checkWebhookUrl(body.url, webhookPolicy);
    if (!url.ok) return c.json({ error: url.reason }, 400);
    const secret = newWebhookSecret();
    const row = await db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.id, body.workspaceId),
            inArray(workspaces.id, memberWorkspaces(tx, userId)),
          ),
        )
        .for('key share');
      if (!workspace) return 'workspace';
      if (body.projectId && !(await activeProject(tx, userId, body.workspaceId, body.projectId)))
        return 'project';
      if (body.mentionAgentId) {
        const refused = await checkAgent(
          tx,
          userId,
          body.workspaceId,
          body.mentionAgentId,
          body.projectId,
        );
        if (refused) return refused;
      }
      if (body.statusIds && body.projectId) {
        const refused = await checkStatuses(tx, userId, body.projectId, body.statusIds);
        if (refused) return refused;
      }
      const [inserted] = await tx
        .insert(webhooks)
        .values({
          id: uuidv7(),
          userId,
          workspaceId: body.workspaceId,
          projectId: body.projectId,
          name: body.name,
          url: url.checked.url.toString(),
          encryptedSecret: encryptSecret(secret, webhookSecretKey),
          ignoreTokenWrites: body.ignoreTokenWrites,
          quietWindowSeconds: body.quietWindowSeconds ?? 0,
          mentionAgentId: body.mentionAgentId ?? null,
          agentTrigger: body.agentTrigger ?? 'mentions',
          changeTypes: body.changeTypes ?? null,
          statusIds: body.statusIds ?? null,
          ignoreIntegrationWrites: body.ignoreIntegrationWrites ?? false,
        })
        .returning();
      return inserted!;
    });
    if (row === 'workspace') return c.json({ error: 'Workspace not found' }, 404);
    if (row === 'project') return c.json({ error: 'Project not found' }, 404);
    if ('error' in row) return c.json(row, 400);
    return c.json(webhookSecretResponseSchema.parse({ secret, webhook: metadata(row) }), 201);
  })
  .patch('/:id', idParam, zValidator('json', updateWebhookSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const { undoes, ...body } = c.req.valid('json');
    let url: string | undefined;
    if (body.url !== undefined) {
      const checked = checkWebhookUrl(body.url, webhookPolicy);
      if (!checked.ok) return c.json({ error: checked.reason }, 400);
      url = checked.checked.url.toString();
    }
    const updated = await db.transaction(async (tx) => {
      if (undoes) {
        // Held as `updateWebhook` holds it, so nothing changes between this check and the undo.
        const [current] = await tx
          .select()
          .from(webhooks)
          .where(
            and(
              eq(webhooks.id, id),
              eq(webhooks.userId, userId),
              inArray(webhooks.workspaceId, memberWorkspaces(tx, userId)),
            ),
          )
          .for('no key update');
        if (!current) return 'webhook';
        const now = metadata(current, await existingStatuses(tx, current));
        if (!(await undoable(tx, userId, { kind: 'webhook', id }, undoes, now)))
          return 'changed-since';
      }
      return updateWebhook(tx, userId, id, { ...body, ...(url === undefined ? {} : { url }) });
    });
    if (updated === 'webhook') return c.json({ error: 'Webhook not found' }, 404);
    if (updated === 'project') return c.json({ error: 'Project not found' }, 404);
    if (updated === 'changed-since') return c.json(changedSince, 409);
    if ('error' in updated) return c.json(updated, 400);
    return c.json(webhookResponseSchema.parse({ webhook: await described(updated) }));
  })
  .delete('/:id', idParam, async (c) => {
    const { id } = c.req.valid('param');
    await db
      .delete(webhooks)
      .where(and(eq(webhooks.id, id), eq(webhooks.userId, c.get('user')!.id)));
    return c.body(null, 204);
  })
  /** Replaces the signing secret, which is shown once. */
  .post('/:id/secret', idParam, async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const current = await ownWebhook(userId, id);
    if (!current || !(await isMember(db, userId, current.workspaceId)))
      return c.json({ error: 'Webhook not found' }, 404);
    const secret = newWebhookSecret();
    const [updated] = await db
      .update(webhooks)
      .set({ encryptedSecret: encryptSecret(secret, webhookSecretKey) })
      .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
      .returning();
    if (!updated) return c.json({ error: 'Webhook not found' }, 404);
    return c.json(
      webhookSecretResponseSchema.parse({
        secret,
        webhook: await described(updated),
      }),
    );
  })
  /** Sends a `webhook.test` delivery now and answers with how it went. */
  .post('/:id/test', idParam, async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const hook = await ownWebhook(userId, id);
    if (!hook || !(await isMember(db, userId, hook.workspaceId)))
      return c.json({ error: 'Webhook not found' }, 404);
    const deliveryId = uuidv7();
    const project = hook.projectId
      ? await activeProject(db, userId, hook.workspaceId, hook.projectId)
      : undefined;
    const payload = buildPayload(
      deliveryId,
      {
        event: 'webhook.test',
        workspaceId: hook.workspaceId,
        projectId: hook.projectId,
        entityType: 'webhook',
        kind: 'test',
      },
      { userId },
      project?.key ?? null,
      new Date(),
    );
    const secret = decryptSecret(hook.encryptedSecret, webhookSecretKey);
    const result = secret
      ? await sendWebhook(
          {
            url: hook.url,
            secret,
            event: 'webhook.test',
            deliveryId,
            body: JSON.stringify(payload),
          },
          webhookPolicy,
        )
      : {
          ok: false,
          responseStatus: null,
          error: 'The signing secret cannot be read. Make a new secret.',
        };
    await recordOutcome(hook.id, result);
    const updated = (await ownWebhook(userId, id)) ?? hook;
    return c.json(
      webhookTestResponseSchema.parse({
        deliveryId,
        ...result,
        webhook: await described(updated),
      }),
    );
  });

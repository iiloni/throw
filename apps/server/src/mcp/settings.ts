import {
  compareStatuses,
  foldName,
  type McpInput,
  type McpOutput,
  mcpTools,
  WEBHOOK_CHANGE_TYPES,
} from '@throw/shared';
import { and, eq, gt, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { type Db, db, type Transaction } from '../db/client';
import { agents, projects, statuses, webhooks } from '../db/schema';
import { recordAgentChange } from '../lib/agentChanges';
import type { McpActor, TokenAgent } from '../lib/mcpCredential';
import { workspaceMentionables } from '../lib/mentionables';
import { isPgError, PG_UNIQUE_VIOLATION } from '../lib/pgError';
import { memberWorkspaces } from '../lib/workspaces';
import { publicDeliveryError } from '../webhooks/send';
import { updateWebhook } from '../webhooks/update';
import { inScope, notFoundMessage, reaches } from './grant';
import { ToolError } from './read';
import { editedAgent, outcome, planEdit } from './structure';
import { structureOperation } from './structureOperations';

/**
 * The owner's settings an agent may change over MCP (THR-332, ADR 0014): a webhook's filters and
 * an agent's name and look. Never what widens an agent's access, a webhook's address, secret or
 * target, or anything that would send the board's activity somewhere new.
 */

type WebhookView = McpOutput<'list_webhooks'>['items'][number];

function hostOf(url: string) {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/**
 * The webhooks an agent limited to some projects reaches: those that follow only its projects,
 * and those that wake it, for its mentions anywhere too, since a linked webhook sends nothing
 * from a project its agent does not reach. One for the whole workspace, or for another agent's
 * mentions beyond one project, takes every project.
 */
function follows(actor: McpActor) {
  if (actor.projectIds === null) return undefined;
  const own = eq(webhooks.mentionAgentId, actor.viaAgentId);
  return or(
    and(own, isNull(webhooks.projectId)),
    and(
      inScope(actor, webhooks.projectId),
      or(own, isNull(webhooks.mentionAgentId), eq(webhooks.agentTrigger, 'mentions')),
    ),
  );
}

/** The same, of a webhook as an earlier call described it. */
function reachesView(actor: McpActor, view: WebhookView) {
  if (actor.projectIds === null) return true;
  const own = view.agent?.id === actor.viaAgentId;
  return view.project
    ? reaches(actor, view.project.id) && (own || view.agentTrigger !== 'project_and_mentions')
    : own;
}

/** The owner's webhooks the agent can reach, without their addresses or secrets. */
async function webhookViews(
  queryable: Db | Transaction,
  actor: McpActor,
  { where, limit }: { where?: SQL; limit?: number },
): Promise<WebhookView[]> {
  const query = queryable
    .select({
      webhook: webhooks,
      project: {
        id: projects.id,
        key: projects.key,
        name: projects.name,
        trashed: sql<boolean>`${projects.deletedAt} IS NOT NULL`,
      },
      agent: { id: agents.id, name: agents.name },
    })
    .from(webhooks)
    .leftJoin(projects, eq(projects.id, webhooks.projectId))
    .leftJoin(agents, eq(agents.id, webhooks.mentionAgentId))
    .where(
      and(
        eq(webhooks.userId, actor.userId),
        inArray(webhooks.workspaceId, memberWorkspaces(queryable, actor.userId, actor.workspaceId)),
        follows(actor),
        where,
      ),
    )
    .orderBy(webhooks.id)
    .$dynamic();
  if (limit !== undefined) query.limit(limit);
  const rows = await query;
  const statusIds = rows.flatMap(({ webhook }) => webhook.statusIds ?? []);
  const found = statusIds.length
    ? await queryable
        .select({
          id: statuses.id,
          projectId: statuses.projectId,
          name: statuses.name,
          category: statuses.category,
          position: statuses.position,
        })
        .from(statuses)
        .where(
          and(
            inArray(statuses.id, statusIds),
            inArray(
              statuses.workspaceId,
              memberWorkspaces(queryable, actor.userId, actor.workspaceId),
            ),
          ),
        )
    : [];
  found.sort(compareStatuses);
  return rows.map(({ webhook, project, agent }) => {
    // A deleted status stays in the filter but is not listed, as in Settings.
    const chosen =
      webhook.statusIds &&
      found.filter(
        ({ id, projectId }) => projectId === webhook.projectId && webhook.statusIds?.includes(id),
      );
    return {
      id: webhook.id,
      name: webhook.name,
      host: hostOf(webhook.url),
      project,
      agent,
      agentTrigger: agent && webhook.agentTrigger,
      changeTypes: webhook.changeTypes && inOrder(webhook.changeTypes),
      statusIds: chosen?.map(({ id }) => id) ?? null,
      statusNames: chosen?.map(({ name }) => name) ?? null,
      ignoreTokenWrites: webhook.ignoreTokenWrites,
      ignoreIntegrationWrites: webhook.ignoreIntegrationWrites,
      quietWindowSeconds: webhook.quietWindowSeconds,
      enabled: webhook.enabled,
      lastDelivery: webhook.lastDeliveryAt &&
        webhook.lastDeliveryStatus && {
          at: webhook.lastDeliveryAt.toISOString(),
          outcome: webhook.lastDeliveryStatus,
          responseStatus: webhook.lastResponseStatus,
          error: publicDeliveryError(webhook.lastError),
        },
    };
  });
}

export async function listWebhooksTool(
  actor: McpActor,
  { cursor, limit }: McpInput<'list_webhooks'>,
): Promise<McpOutput<'list_webhooks'>> {
  const rows = await webhookViews(db, actor, {
    where: cursor ? gt(webhooks.id, cursor) : undefined,
    limit: limit + 1,
  });
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? items.at(-1)!.id : null };
}

const inOrder = (types: readonly string[]) =>
  WEBHOOK_CHANGE_TYPES.filter((type) => types.includes(type));

/** Kinds and statuses are sets: put both sides in one order, so only their members compare. */
const sorted = (ids: readonly string[] | null) =>
  ids && [...new Set(ids.map((id) => id.toLowerCase()))].sort();

const LOOP_NOTICE =
  'This webhook sends changes agents make through MCP, your own included. If it wakes you, each thing you write can wake you again, in a loop. Set ignoreTokenWrites back to true unless its receiver skips your changes.';

export async function updateWebhookTool(
  actor: McpActor,
  input: McpInput<'update_webhook'>,
): Promise<McpOutput<'update_webhook'>> {
  const { operationId, webhookId, changes } = input;
  const where = eq(webhooks.id, webhookId);
  const missing = () => new ToolError(notFoundMessage(actor, 'Webhook'));
  // Checked before a retry can return its saved result, and again under the lock.
  if (!(await webhookViews(db, actor, { where })).length) throw missing();
  const result = await structureOperation(
    actor,
    'update_webhook',
    input,
    mcpTools.update_webhook.output,
    async (tx) => {
      // Locked before it is read: a joined read that waited for the lock would pair the webhook as
      // it is now with the project and agent it had before.
      await tx
        .select({ id: webhooks.id })
        .from(webhooks)
        .where(
          and(
            where,
            eq(webhooks.userId, actor.userId),
            inArray(webhooks.workspaceId, memberWorkspaces(tx, actor.userId, actor.workspaceId)),
          ),
        )
        .for('no key update');
      const [current] = await webhookViews(tx, actor, { where });
      if (!current) throw missing();
      const { changeTypes, statusIds, ...rest } = changes;
      const { conflicts, patch } = planEdit(
        { ...current, statusIds: sorted(current.statusIds) },
        {
          ...rest,
          changeTypes: changeTypes && {
            before: changeTypes.before && inOrder(changeTypes.before),
            after: changeTypes.after && inOrder(changeTypes.after),
          },
          statusIds: statusIds && {
            before: sorted(statusIds.before),
            after: sorted(statusIds.after),
          },
        },
      );
      if (conflicts.length) return outcome(operationId, current, conflicts);
      const changed = Object.keys(patch) as (keyof typeof patch)[];
      if (changed.length === 0) return outcome(operationId, current);
      const updated = await updateWebhook(tx, actor.userId, webhookId, patch);
      if (typeof updated === 'string') throw missing();
      if ('error' in updated) throw new ToolError(updated.error);
      const [after] = await webhookViews(tx, actor, { where });
      if (!after) throw missing();
      await recordAgentChange(
        tx,
        actor,
        { kind: 'webhook', id: webhookId },
        changed.map((field) => ({ field, before: current[field], after: after[field] })),
      );
      // Its own changes never wake a linked agent, so only an unlinked webhook can loop alone.
      const loops =
        (patch.ignoreTokenWrites === false || patch.enabled === true) &&
        !after.ignoreTokenWrites &&
        !after.agent;
      return { ...outcome(operationId, after), ...(loops ? { notice: LOOP_NOTICE } : {}) };
    },
  );
  // A saved result describes the webhook as it was, perhaps in a project out of reach since.
  if (!reachesView(actor, result.current)) throw missing();
  return result;
}

export async function updateAgentTool(
  actor: McpActor,
  input: McpInput<'update_agent'>,
  roster?: readonly TokenAgent[],
): Promise<McpOutput<'update_agent'>> {
  const { operationId, changes } = input;
  const targetId = editedAgent(actor, input.agent, roster, 'name and look');
  const taken = () =>
    new ToolError(
      `“${changes.name?.after}” is already the name of someone in this workspace, so mentions could not tell them apart. Nothing was changed. Choose another name.`,
    );
  // Bind even an implicit or renamed target to its id before looking up a saved result.
  const request = { ...input, targetId, actorId: actor.viaAgentId };
  try {
    return await structureOperation(
      actor,
      'update_agent',
      request,
      mcpTools.update_agent.output,
      async (tx) => {
        const target = and(
          eq(agents.id, targetId),
          eq(agents.userId, actor.userId),
          inArray(agents.workspaceId, memberWorkspaces(tx, actor.userId, actor.workspaceId)),
        );
        // For update, as a rename changes a unique key.
        const [current] = await tx
          .select({
            id: agents.id,
            name: agents.name,
            subtitle: agents.subtitle,
            color: agents.color,
            icon: agents.icon,
          })
          .from(agents)
          .where(target)
          .for('update');
        if (!current) throw new ToolError('Agent not found.');
        const { conflicts, patch } = planEdit(current, changes);
        if (conflicts.length) return outcome(operationId, current, conflicts);
        const changed = Object.keys(patch) as (keyof typeof patch)[];
        if (changed.length === 0) return outcome(operationId, current);
        if (patch.name !== undefined) {
          // Settings refuses only the owner's own agents of that exact name. An agent may not
          // take a name that would stop typed mentions of someone else from linking either.
          // Agents' renames take turns, so two cannot take one name in different cases at once.
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${`agent-names/${actor.workspaceId}`}, 0))`,
          );
          const name = foldName(patch.name);
          const others = await workspaceMentionables(tx, actor.workspaceId);
          if (others.some((other) => other.id !== targetId && foldName(other.name.trim()) === name))
            throw taken();
        }
        await tx.update(agents).set(patch).where(target);
        const after = { ...current, ...patch };
        await recordAgentChange(
          tx,
          actor,
          { kind: 'agent', id: targetId },
          changed.map((field) => ({ field, before: current[field], after: after[field] })),
        );
        return outcome(operationId, after);
      },
    );
  } catch (error) {
    if (changes.name && isPgError(error, PG_UNIQUE_VIOLATION)) throw taken();
    throw error;
  }
}

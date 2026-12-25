import { mentionsOnly, type UpdateWebhook } from '@throw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import { agentProjectScopes, agents, projects, statuses, webhooks } from '../db/schema';
import { isMember, memberWorkspaces } from '../lib/workspaces';
import { dropUnfollowed, shortenWaiting } from './enqueue';

type Row = typeof webhooks.$inferSelect;

/** A project the user can reach, active, in the given workspace. */
export async function activeProject(
  queryable: Db | Transaction,
  userId: string,
  workspaceId: string,
  projectId: string,
) {
  const [project] = await queryable
    .select({ id: projects.id, key: projects.key })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        eq(projects.workspaceId, workspaceId),
        isNull(projects.deletedAt),
        inArray(projects.workspaceId, memberWorkspaces(queryable, userId)),
      ),
    );
  return project;
}

/**
 * Checks the agent a webhook links to (THR-216): the user's own in the workspace, reaching the
 * webhook's project, if it has one, through its project scope (THR-252), since the webhook
 * follows only what the agent may read. Held until the write commits, so a merge, deletion or
 * change of the agent's projects waits for it. Answers what is wrong, or null.
 */
export async function checkAgent(
  tx: Transaction,
  userId: string,
  workspaceId: string,
  agentId: string,
  projectId: string | null,
) {
  const [agent] = await tx
    .select({ id: agents.id, name: agents.name, projectScope: agents.projectScope })
    .from(agents)
    .where(
      and(
        eq(agents.id, agentId),
        eq(agents.userId, userId),
        eq(agents.workspaceId, workspaceId),
        inArray(agents.workspaceId, memberWorkspaces(tx, userId)),
      ),
    )
    .for('key share');
  if (!agent) return agentNotFound;
  if (projectId === null || agent.projectScope === 'all') return null;
  const [reached] = await tx
    .select({ projectId: agentProjectScopes.projectId })
    .from(agentProjectScopes)
    .where(
      and(eq(agentProjectScopes.agentId, agent.id), eq(agentProjectScopes.projectId, projectId)),
    );
  return reached
    ? null
    : {
        error: `${agent.name} cannot reach that project. Choose one of its projects, or change its access in Settings → Agents.`,
      };
}

/**
 * Checks a status filter (THR-165): every status one of the project's. Answers what is wrong, or
 * null.
 */
export async function checkStatuses(
  tx: Transaction,
  userId: string,
  projectId: string,
  statusIds: readonly string[],
) {
  const found = await tx
    .select({ id: statuses.id })
    .from(statuses)
    .where(
      and(
        eq(statuses.projectId, projectId),
        inArray(statuses.id, [...statusIds]),
        inArray(statuses.workspaceId, memberWorkspaces(tx, userId)),
      ),
    );
  return found.length === statusIds.length
    ? null
    : { error: 'Choose statuses of the webhook’s project' };
}

/** Of a webhook's status filter, the statuses its project still has, for `metadata`. */
export async function existingStatuses(queryable: Db | Transaction, row: Row) {
  if (!row.projectId || !row.statusIds?.length) return undefined;
  const found = await queryable
    .select({ id: statuses.id })
    .from(statuses)
    .where(
      and(
        eq(statuses.projectId, row.projectId),
        eq(statuses.workspaceId, row.workspaceId),
        inArray(statuses.id, row.statusIds),
      ),
    );
  return new Set(found.map(({ id }) => id));
}

const filtersNeed = {
  error: 'Filters apply to every change in a project, not to an agent’s mentions alone',
};
const statusesNeed = { error: 'Choose a project to filter by status' };

const agentNotFound = { error: 'Choose one of your agents in the webhook’s workspace' };
const triggerNeeds = {
  error: 'Every change in a project and an agent’s mentions needs both an agent and a project',
};

/**
 * Changes one of the user's webhooks, for Settings and MCP alike (THR-332), so a change means the
 * same from either: filters are worked out against the target, and what waits is brought forward
 * or dropped to match. Answers what was not found or what is wrong, having written nothing. A
 * `url` has already passed the address policy.
 */
export async function updateWebhook(
  tx: Transaction,
  userId: string,
  id: string,
  body: Omit<UpdateWebhook, 'undoes'>,
) {
  // Read under the row's lock, so the target and filters worked out from it are those this
  // write replaces: a concurrent edit of its project would otherwise keep a status filter
  // of the project it left. No key update, so writes queueing for it, which hold its key,
  // go on meanwhile.
  const [current] = await tx
    .select()
    .from(webhooks)
    .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
    .for('no key update');
  // A webhook for a workspace the owner has left can still be listed and deleted.
  if (!current || !(await isMember(tx, userId, current.workspaceId))) return 'webhook';
  if (body.projectId && !(await activeProject(tx, userId, current.workspaceId, body.projectId)))
    return 'project';
  const target = {
    projectId: body.projectId !== undefined ? body.projectId : current.projectId,
    mentionAgentId:
      body.mentionAgentId !== undefined ? body.mentionAgentId : current.mentionAgentId,
    agentTrigger: body.agentTrigger ?? current.agentTrigger,
  };
  if (
    target.agentTrigger === 'project_and_mentions' &&
    (!target.mentionAgentId || !target.projectId)
  ) {
    // An app from before THR-252 sends no trigger: clearing the agent or the project leaves
    // what it shows, a plain webhook or one of the agent's mentions alone.
    if (body.agentTrigger) return triggerNeeds;
    target.agentTrigger = 'mentions';
  }
  // Filters follow the target (THR-165). Left out, they stay, except that an agent's
  // mentions alone take none and a status filter goes with the project it named, so an app
  // from before filters can still retarget a filtered webhook.
  const alone = mentionsOnly(target);
  if (alone && (body.changeTypes || body.statusIds)) return filtersNeed;
  if (!target.projectId && body.statusIds) return statusesNeed;
  const changeTypes = alone
    ? null
    : body.changeTypes !== undefined
      ? body.changeTypes
      : current.changeTypes;
  const statusIds =
    alone || !target.projectId
      ? null
      : body.statusIds !== undefined
        ? body.statusIds
        : target.projectId === current.projectId
          ? current.statusIds
          : null;
  const filters = {
    changeTypes,
    statusIds,
    ignoreTokenWrites: body.ignoreTokenWrites ?? current.ignoreTokenWrites,
    ignoreIntegrationWrites: body.ignoreIntegrationWrites ?? current.ignoreIntegrationWrites,
  };
  const retargeted =
    target.projectId !== current.projectId ||
    target.mentionAgentId !== current.mentionAgentId ||
    target.agentTrigger !== current.agentTrigger;
  const same = (a: readonly string[] | null, b: readonly string[] | null) =>
    a === b || (a !== null && b !== null && a.length === b.length && a.every((x) => b.includes(x)));
  const refiltered =
    !same(changeTypes, current.changeTypes) ||
    !same(statusIds, current.statusIds) ||
    filters.ignoreTokenWrites !== current.ignoreTokenWrites ||
    filters.ignoreIntegrationWrites !== current.ignoreIntegrationWrites;
  // A change of the agent or its project is checked again; a rename leaves be one whose
  // agent's scope has narrowed since, which follows nothing there meanwhile.
  if (retargeted && target.mentionAgentId) {
    const refused = await checkAgent(
      tx,
      userId,
      current.workspaceId,
      target.mentionAgentId,
      target.projectId,
    );
    if (refused) return refused;
  }
  if (statusIds && body.statusIds !== undefined) {
    const refused = await checkStatuses(tx, userId, target.projectId!, statusIds);
    if (refused) return refused;
  }
  const [row] = await tx
    .update(webhooks)
    .set({
      ...body,
      agentTrigger: target.agentTrigger,
      changeTypes,
      statusIds,
    })
    .where(and(eq(webhooks.id, id), eq(webhooks.userId, userId)))
    .returning();
  if (!row) return 'webhook';
  if (body.quietWindowSeconds !== undefined) await shortenWaiting(tx, row, body.quietWindowSeconds);
  // What waits under a wider target than the new one would never have been queued.
  if (retargeted || refiltered) await dropUnfollowed(tx, row, { ...target, ...filters });
  return row;
}

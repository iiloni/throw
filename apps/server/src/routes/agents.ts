import { zValidator } from '@hono/zod-validator';
import {
  type Agent,
  agentSchema,
  agentsResponseSchema,
  createAgentSchema,
  mergeAgentSchema,
  updateAgentSchema,
} from '@throw/shared';
import { and, asc, eq, inArray, ne, or } from 'drizzle-orm';
import { Hono } from 'hono';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { type Db, db, type Transaction } from '../db/client';
import { agentProjectScopes, agents, mcpTokenAgents, mcpTokens, projects } from '../db/schema';
import { agentChangesOf, changedSince, undoable } from '../lib/agentChanges';
import { deleteAgent, mergeAgents } from '../lib/agents';
import { isPgError, PG_UNIQUE_VIOLATION } from '../lib/pgError';
import { requireUser } from '../lib/requireUser';
import { memberWorkspaces } from '../lib/workspaces';
import { dropUnreached } from '../webhooks/enqueue';

const idParam = zValidator('param', z.object({ id: z.uuid() }));
const nameTaken = { error: 'You already have an agent of that name in this workspace' };
const otherProjects = { error: 'Choose projects in the agent’s workspace' };

/**
 * Replaces an agent's projects (THR-215): null for every project, or an allowlist of the
 * workspace's projects, trashed ones included. False, having written nothing, when one is not
 * in its workspace.
 */
async function setProjects(
  tx: Transaction,
  agent: { id: string; workspaceId: string },
  projectIds: string[] | null,
) {
  if (projectIds?.length) {
    // Key share keeps each project from being purged until the allowlist names it.
    const found = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(inArray(projects.id, projectIds), eq(projects.workspaceId, agent.workspaceId)))
      .for('key share');
    if (found.length !== projectIds.length) return false;
  }
  await tx
    .update(agents)
    .set({ projectScope: projectIds === null ? 'all' : 'selected' })
    .where(eq(agents.id, agent.id));
  await tx.delete(agentProjectScopes).where(eq(agentProjectScopes.agentId, agent.id));
  if (projectIds?.length)
    await tx
      .insert(agentProjectScopes)
      .values(projectIds.map((projectId) => ({ agentId: agent.id, projectId })));
  return true;
}

const connectionColumns = {
  id: mcpTokens.id,
  agentId: mcpTokens.agentId,
  agentScope: mcpTokens.agentScope,
  workspaceId: mcpTokens.workspaceId,
  name: mcpTokens.name,
  clientId: mcpTokens.clientId,
  clientName: mcpTokens.clientName,
  createdAt: mcpTokens.createdAt,
  lastUsedAt: mcpTokens.lastUsedAt,
};

const connectionOf = (token: {
  id: string;
  name: string;
  clientId: string | null;
  clientName: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
}) => ({
  id: token.id,
  kind: token.clientId === null ? ('token' as const) : ('app' as const),
  name: token.name,
  clientName: token.clientName,
  createdAt: token.createdAt.toISOString(),
  lastUsedAt: token.lastUsedAt?.toISOString() ?? null,
});

/**
 * The person's agents in a workspace they belong to, with the tokens and apps pinned to each
 * and the shared ones that may act as it (THR-237), in the order they were made, so rows stay
 * put as they are used. `ids` narrows them.
 */
async function loadAgents(
  queryable: Db | Transaction,
  userId: string,
  { workspaceId, ids }: { workspaceId?: string; ids?: string[] },
): Promise<Agent[]> {
  const rows = await queryable
    .select()
    .from(agents)
    .where(
      and(
        eq(agents.userId, userId),
        inArray(agents.workspaceId, memberWorkspaces(queryable, userId, workspaceId)),
        ids ? inArray(agents.id, ids) : undefined,
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id));
  if (rows.length === 0) return [];
  const agentIds = rows.map(({ id }) => id);
  const tokens = await queryable
    .select(connectionColumns)
    .from(mcpTokens)
    .where(
      and(
        eq(mcpTokens.userId, userId),
        or(
          inArray(mcpTokens.agentId, agentIds),
          and(
            ne(mcpTokens.agentScope, 'pinned'),
            inArray(mcpTokens.workspaceId, [...new Set(rows.map((row) => row.workspaceId))]),
          ),
        ),
      ),
    )
    .orderBy(asc(mcpTokens.createdAt), asc(mcpTokens.id));
  const selected = tokens.filter(({ agentScope }) => agentScope === 'selected');
  const allowed = selected.length
    ? await queryable
        .select({ tokenId: mcpTokenAgents.tokenId, agentId: mcpTokenAgents.agentId })
        .from(mcpTokenAgents)
        .where(
          inArray(
            mcpTokenAgents.tokenId,
            selected.map(({ id }) => id),
          ),
        )
    : [];
  /** Whether a shared token may act as the agent. */
  const reaches = (token: (typeof tokens)[number], agent: (typeof rows)[number]) =>
    token.workspaceId === agent.workspaceId &&
    (token.agentScope === 'all' ||
      allowed.some((row) => row.tokenId === token.id && row.agentId === agent.id));
  const scopes = await queryable
    .select({ agentId: agentProjectScopes.agentId, projectId: agentProjectScopes.projectId })
    .from(agentProjectScopes)
    .where(
      inArray(
        agentProjectScopes.agentId,
        rows.map(({ id }) => id),
      ),
    )
    .orderBy(asc(agentProjectScopes.projectId));
  const changes = await agentChangesOf(queryable, userId, 'agent', agentIds);
  return rows.map((agent) =>
    agentSchema.parse({
      id: agent.id,
      workspaceId: agent.workspaceId,
      name: agent.name,
      subtitle: agent.subtitle,
      color: agent.color,
      icon: agent.icon,
      instructions: agent.instructions,
      paused: agent.paused,
      access: agent.access,
      projectIds:
        agent.projectScope === 'all'
          ? null
          : scopes.filter((scope) => scope.agentId === agent.id).map(({ projectId }) => projectId),
      createdAt: agent.createdAt.toISOString(),
      connections: tokens
        .filter((token) => token.agentScope === 'pinned' && token.agentId === agent.id)
        .map(connectionOf),
      sharedConnections: tokens
        .filter((token) => token.agentScope !== 'pinned' && reaches(token, agent))
        .map((token) => ({
          ...connectionOf(token),
          agentScope: token.agentScope,
          isDefault: token.agentId === agent.id,
        })),
      agentChanges: changes.get(agent.id) ?? [],
    }),
  );
}

/** An agent of the person's in a workspace they still belong to, locked for the change. */
async function lockOwned(tx: Transaction, userId: string, id: string) {
  const [agent] = await tx
    .select({ id: agents.id, workspaceId: agents.workspaceId })
    .from(agents)
    .where(
      and(
        eq(agents.id, id),
        eq(agents.userId, userId),
        inArray(agents.workspaceId, memberWorkspaces(tx, userId)),
      ),
    )
    .for('update');
  return agent;
}

/**
 * Settings → Agents (THR-201): the roles a person's MCP clients act as, managed apart from the
 * tokens they connect with. Only their owner sees or changes them. Online only, as tokens are.
 */
export const agentRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .use(requireUser)
  .get('/', zValidator('query', z.object({ workspaceId: z.uuid() })), async (c) => {
    const { workspaceId } = c.req.valid('query');
    return c.json(
      agentsResponseSchema.parse({
        agents: await loadAgents(db, c.get('user')!.id, { workspaceId }),
      }),
    );
  })
  .post('/', zValidator('json', createAgentSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { workspaceId, ...fields } = c.req.valid('json');
    try {
      const created = await db.transaction(async (tx) => {
        const [member] = await memberWorkspaces(tx, userId, workspaceId);
        if (!member) return null;
        const id = uuidv7();
        await tx.insert(agents).values({ id, userId, workspaceId, ...fields });
        return (await loadAgents(tx, userId, { ids: [id] }))[0]!;
      });
      return created
        ? c.json(agentSchema.parse(created), 201)
        : c.json({ error: 'Workspace not found' }, 404);
    } catch (error) {
      if (isPgError(error, PG_UNIQUE_VIOLATION)) return c.json(nameTaken, 409);
      throw error;
    }
  })
  // Renaming an agent changes how its mentions, comments and history read, not its tokens.
  .patch('/:id', idParam, zValidator('json', updateAgentSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const { projectIds, undoes, ...fields } = c.req.valid('json');
    try {
      const updated = await db.transaction(async (tx) => {
        const agent = await lockOwned(tx, userId, id);
        if (!agent) return null;
        if (undoes) {
          const [current] = await loadAgents(tx, userId, { ids: [id] });
          if (!current || !(await undoable(tx, userId, { kind: 'agent', id }, undoes, current)))
            return 'changed-since' as const;
        }
        // Checked before anything is written, so a refused allowlist changes nothing.
        if (projectIds !== undefined && !(await setProjects(tx, agent, projectIds)))
          return 'other-projects' as const;
        if (Object.keys(fields).length > 0)
          await tx.update(agents).set(fields).where(eq(agents.id, id));
        return (await loadAgents(tx, userId, { ids: [id] }))[0]!;
      });
      if (updated === 'other-projects') return c.json(otherProjects, 400);
      if (updated === 'changed-since') return c.json(changedSince, 409);
      // Its linked webhooks drop what waits from projects it no longer reaches (THR-252).
      if (updated && projectIds !== undefined)
        await db.transaction((tx) => dropUnreached(tx, updated.id));
      return updated
        ? c.json(agentSchema.parse(updated))
        : c.json({ error: 'Agent not found' }, 404);
    } catch (error) {
      if (isPgError(error, PG_UNIQUE_VIOLATION)) return c.json(nameTaken, 409);
      throw error;
    }
  })
  // Only an agent with nothing pinned to it goes; one with tokens is merged or has them moved.
  // Shared tokens stay without it (THR-237). Mentions of it keep the name they were written with.
  .delete('/:id', idParam, async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const result = await db.transaction(async (tx) => {
      if (!(await lockOwned(tx, userId, id))) return 'gone' as const;
      const [token] = await tx
        .select({ id: mcpTokens.id })
        .from(mcpTokens)
        .where(and(eq(mcpTokens.agentId, id), eq(mcpTokens.agentScope, 'pinned')))
        .limit(1);
      if (token) return 'connected' as const;
      await deleteAgent(tx, id);
      return 'deleted' as const;
    });
    if (result === 'connected')
      return c.json({ error: 'Move or revoke its connections before deleting it' }, 409);
    return c.body(null, 204);
  })
  .post('/:id/merge', idParam, zValidator('json', mergeAgentSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const { intoId } = c.req.valid('json');
    const merged = await db.transaction(async (tx) => {
      // Both must still be in a workspace the person belongs to.
      const [into] = await tx
        .select({ id: agents.id })
        .from(agents)
        .where(
          and(eq(agents.id, intoId), inArray(agents.workspaceId, memberWorkspaces(tx, userId))),
        );
      if (!into || !(await mergeAgents(tx, userId, { fromId: id, intoId }))) return null;
      return (await loadAgents(tx, userId, { ids: [intoId] }))[0] ?? null;
    });
    // The webhooks it took over drop what waits from projects the target does not reach.
    if (merged) await db.transaction((tx) => dropUnreached(tx, merged.id));
    return merged
      ? c.json(agentSchema.parse(merged))
      : c.json({ error: 'Both agents must be yours, in the same workspace' }, 404);
  })
  // Moves one token or app pinned to an agent to this one. What it wrote before stays with the
  // agent it was. A shared one's agents change with the token (THR-237), not here.
  .put(
    '/:id/connections/:tokenId',
    zValidator('param', z.object({ id: z.uuid(), tokenId: z.uuid() })),
    async (c) => {
      const userId = c.get('user')!.id;
      const { id, tokenId } = c.req.valid('param');
      const moved = await db.transaction(async (tx) => {
        const agent = await lockOwned(tx, userId, id);
        if (!agent) return null;
        const [token] = await tx
          .update(mcpTokens)
          .set({ agentId: id })
          .where(
            and(
              eq(mcpTokens.id, tokenId),
              eq(mcpTokens.userId, userId),
              eq(mcpTokens.workspaceId, agent.workspaceId),
              // The update's own guard, so a token made shared meanwhile is not repinned.
              eq(mcpTokens.agentScope, 'pinned'),
            ),
          )
          .returning({ id: mcpTokens.id });
        if (token) return loadAgents(tx, userId, { workspaceId: agent.workspaceId });
        const [shared] = await tx
          .select({ id: mcpTokens.id })
          .from(mcpTokens)
          .where(
            and(
              eq(mcpTokens.id, tokenId),
              eq(mcpTokens.userId, userId),
              eq(mcpTokens.workspaceId, agent.workspaceId),
            ),
          );
        return shared ? ('shared' as const) : null;
      });
      if (moved === 'shared')
        return c.json(
          { error: 'This connection is shared by several agents. Change its agents instead' },
          409,
        );
      return moved
        ? c.json(agentsResponseSchema.parse({ agents: moved }))
        : c.json({ error: 'Agent or connection not found' }, 404);
    },
  );

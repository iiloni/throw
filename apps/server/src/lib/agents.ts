import type { AgentChoice, AgentGrant, AgentScope } from '@throw/shared';
import { and, asc, eq, inArray, like, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { uuidv7 } from 'uuidv7';
import type { Db, Transaction } from '../db/client';
import {
  agentChanges,
  agents,
  commentActivity,
  commentReactions,
  comments,
  mcpTokenAgents,
  mcpTokens,
  structureActivity,
  taskActivity,
  webhooks,
} from '../db/schema';
import { memberWorkspaces } from './workspaces';

/**
 * The agent a new token connects as when no agent is chosen (docs/data-model.md, "Agent"):
 * its owner's agent of that name in the workspace, or a new one. Run in the transaction that
 * inserts the token.
 *
 * The upsert locks the agent it returns until that transaction ends, so a merge or rename of
 * the agent waits for the token or happens before it.
 */
export async function agentFor(
  tx: Transaction,
  { userId, workspaceId, name }: { userId: string; workspaceId: string; name: string },
) {
  const [agent] = await tx
    .insert(agents)
    .values({ id: uuidv7(), userId, workspaceId, name })
    .onConflictDoUpdate({
      target: [agents.workspaceId, agents.userId, agents.name],
      set: { name: sql`excluded.name` },
    })
    .returning({ id: agents.id });
  return agent!.id;
}

/**
 * The agent a token being created or approved acts as: the one chosen by id, which must be
 * the owner's in that workspace (null otherwise), or the owner's agent of a name, made if new.
 * Without a choice, the agent of the token's own name.
 */
export async function chosenAgent(
  tx: Transaction,
  scope: { userId: string; workspaceId: string; tokenName: string },
  choice: AgentChoice | undefined,
): Promise<string | null> {
  if (choice && 'id' in choice) {
    const [agent] = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(ownedAgent(scope, choice.id))
      .for('key share');
    return agent?.id ?? null;
  }
  return agentFor(tx, { ...scope, name: choice?.name ?? scope.tokenName });
}

function ownedAgent({ userId, workspaceId }: { userId: string; workspaceId?: string }, id: string) {
  return and(
    eq(agents.id, id),
    eq(agents.userId, userId),
    workspaceId === undefined ? undefined : eq(agents.workspaceId, workspaceId),
  );
}

/** The agents a token or app acts as (THR-237), as creation, approval or `PATCH` ask. */
export type AgentGrantRequest = {
  agentScope?: AgentScope;
  allowedAgentIds?: string[];
  agent?: AgentChoice | null;
};

/** A grant checked against its owner's agents, ready to write. */
export type CheckedGrant = {
  agentScope: AgentScope;
  agentId: string | null;
  allowedAgentIds: string[];
};

/**
 * Checks a grant against the owner's agents in the token's workspace, in the transaction that
 * writes it, and locks each one it names until then. A pinned token's agent and an `all`
 * token's default may be named, joining or starting that agent; a `selected` token's agents
 * and default are named by id (the shared schema keeps the default among them). Null when
 * an agent is not the owner's in that workspace.
 */
export async function checkGrant(
  tx: Transaction,
  scope: { userId: string; workspaceId: string; tokenName: string },
  { agentScope = 'pinned', allowedAgentIds = [], agent }: AgentGrantRequest,
): Promise<CheckedGrant | null> {
  if (agentScope === 'pinned') {
    const agentId = await chosenAgent(tx, scope, agent ?? undefined);
    return agentId ? { agentScope, agentId, allowedAgentIds: [] } : null;
  }
  if (agentScope === 'selected') {
    const found = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          inArray(agents.id, allowedAgentIds),
          eq(agents.userId, scope.userId),
          eq(agents.workspaceId, scope.workspaceId),
        ),
      )
      .orderBy(agents.id)
      .for('key share');
    if (found.length !== allowedAgentIds.length) return null;
    const agentId = agent && 'id' in agent ? agent.id.toLowerCase() : null;
    if (agentId !== null && !allowedAgentIds.includes(agentId)) return null;
    return { agentScope, agentId, allowedAgentIds };
  }
  if (!agent) return { agentScope, agentId: null, allowedAgentIds: [] };
  const agentId = await chosenAgent(tx, scope, agent);
  return agentId ? { agentScope, agentId, allowedAgentIds: [] } : null;
}

/** Writes a checked grant to a token that exists, replacing a `selected` one's agents. */
export async function writeGrant(tx: Transaction, tokenId: string, grant: CheckedGrant) {
  await tx
    .update(mcpTokens)
    .set({ agentScope: grant.agentScope, agentId: grant.agentId })
    .where(eq(mcpTokens.id, tokenId));
  await tx.delete(mcpTokenAgents).where(eq(mcpTokenAgents.tokenId, tokenId));
  if (grant.allowedAgentIds.length)
    await tx
      .insert(mcpTokenAgents)
      .values(grant.allowedAgentIds.map((agentId) => ({ tokenId, agentId })));
}

/** The grants of some tokens, as the token and app lists return them beside the tokens. */
export async function agentGrants(
  queryable: Db | Transaction,
  tokenIds: readonly string[],
): Promise<AgentGrant[]> {
  if (tokenIds.length === 0) return [];
  const [tokens, allowed] = await Promise.all([
    queryable
      .select({ id: mcpTokens.id, agentScope: mcpTokens.agentScope, agentId: mcpTokens.agentId })
      .from(mcpTokens)
      .where(inArray(mcpTokens.id, [...tokenIds])),
    queryable
      .select({ tokenId: mcpTokenAgents.tokenId, agentId: mcpTokenAgents.agentId })
      .from(mcpTokenAgents)
      // Only the token owner's agents in its workspace, as `tokenAgents` reads them.
      .innerJoin(mcpTokens, eq(mcpTokens.id, mcpTokenAgents.tokenId))
      .innerJoin(
        agents,
        and(
          eq(agents.id, mcpTokenAgents.agentId),
          eq(agents.userId, mcpTokens.userId),
          eq(agents.workspaceId, mcpTokens.workspaceId),
        ),
      )
      .where(inArray(mcpTokenAgents.tokenId, [...tokenIds]))
      .orderBy(asc(agents.name), asc(agents.id)),
  ]);
  const byId = new Map(tokens.map((token) => [token.id, token]));
  return tokenIds.flatMap((tokenId) => {
    const token = byId.get(tokenId);
    if (!token) return [];
    return [
      {
        tokenId,
        agentScope: token.agentScope,
        agentId: token.agentId,
        allowedAgentIds: allowed
          .filter((row) => row.tokenId === tokenId)
          .map(({ agentId }) => agentId),
      },
    ];
  });
}

/**
 * Deletes an agent in the caller's transaction, with the tokens pinned to it, which cannot act
 * as anyone else. Shared tokens stay: it leaves their allowlists, and a default of it is
 * cleared, so their calls then name an agent (THR-237).
 */
export async function deleteAgent(tx: Transaction, id: string) {
  await tx
    .delete(mcpTokens)
    .where(and(eq(mcpTokens.agentId, id), eq(mcpTokens.agentScope, 'pinned')));
  await tx.delete(agents).where(eq(agents.id, id));
}

/** The address a mention of an agent links to (`mentionLink` in `@throw/shared`). */
const mentionAddress = (agentId: string) => `throw-mention:agent:${agentId}`;

/**
 * Folds agent `fromId` into `intoId`, both the owner's in one workspace, in the caller's
 * transaction: its tokens join the target, what it wrote is attributed to the target,
 * mentions of it in comments (and in the change feed's copies of them) name the target, and
 * webhooks linked to it are linked to the target (THR-216), keeping their trigger and following
 * the target's pause and projects from then on (THR-252; the caller drops what they have
 * waiting that the target cannot reach, with `dropUnreached`). Then it is deleted. Returns
 * false when either is not the owner's or they are in different workspaces.
 */
export async function mergeAgents(
  tx: Transaction,
  userId: string,
  { fromId, intoId }: { fromId: string; intoId: string },
) {
  if (fromId === intoId) return false;
  // Locked in id order, so two merges of the same pair in opposite directions cannot deadlock.
  const locked = await tx
    .select({ id: agents.id, workspaceId: agents.workspaceId })
    .from(agents)
    .where(and(eq(agents.userId, userId), sql`${agents.id} IN (${fromId}, ${intoId})`))
    .orderBy(agents.id)
    .for('update');
  const from = locked.find(({ id }) => id === fromId);
  const into = locked.find(({ id }) => id === intoId);
  if (!from || !into || from.workspaceId !== into.workspaceId) return false;
  const { workspaceId } = from;

  // Pinned tokens and shared tokens' defaults move to the target, and shared tokens that may
  // act as it may act as the target instead (THR-237).
  await tx.update(mcpTokens).set({ agentId: intoId }).where(eq(mcpTokens.agentId, fromId));
  await tx.execute(sql`
    INSERT INTO ${mcpTokenAgents} (token_id, agent_id)
    SELECT ${mcpTokenAgents.tokenId}, ${intoId}::uuid FROM ${mcpTokenAgents}
    WHERE ${mcpTokenAgents.agentId} = ${fromId}
    ON CONFLICT DO NOTHING
  `);
  await tx.delete(mcpTokenAgents).where(eq(mcpTokenAgents.agentId, fromId));
  await tx
    .update(webhooks)
    .set({ mentionAgentId: intoId })
    .where(eq(webhooks.mentionAgentId, fromId));
  await tx
    .update(comments)
    .set({ viaAgentId: intoId })
    .where(and(eq(comments.workspaceId, workspaceId), eq(comments.viaAgentId, fromId)));
  // Its reactions become the target's, except where the target already holds the same emoji
  // on the same comment through the same token, which the reactor's uniqueness forbids.
  await tx.execute(sql`
    DELETE FROM ${commentReactions} AS r
    WHERE r.workspace_id = ${workspaceId}::uuid AND r.via_agent_id = ${fromId}::uuid
      AND EXISTS (
        SELECT 1 FROM ${commentReactions} AS kept
        WHERE kept.comment_id = r.comment_id AND kept.user_id = r.user_id
          AND kept.via_token_id IS NOT DISTINCT FROM r.via_token_id
          AND kept.via_agent_id = ${intoId}::uuid AND kept.emoji = r.emoji
      )
  `);
  for (const log of [
    taskActivity,
    commentActivity,
    structureActivity,
    commentReactions,
    agentChanges,
  ])
    await tx
      .update(log)
      .set({ viaAgentId: intoId })
      .where(and(eq(log.workspaceId, workspaceId), eq(log.viaAgentId, fromId)));

  // Ids are hex and hyphens, so neither the pattern nor the replacement needs escaping.
  const before = mentionAddress(fromId);
  const after = mentionAddress(intoId);
  const pattern = `%${before}%`;
  const repoint = (column: AnyPgColumn) =>
    sql`replace(${column}::text, ${before}, ${after})::jsonb`;
  await tx
    .update(comments)
    .set({ body: repoint(comments.body) })
    .where(and(eq(comments.workspaceId, workspaceId), like(sql`${comments.body}::text`, pattern)));
  await tx
    .update(commentActivity)
    .set({
      beforeBody: sql`CASE WHEN ${commentActivity.beforeBody} IS NULL THEN NULL ELSE ${repoint(commentActivity.beforeBody)} END`,
      afterBody: sql`CASE WHEN ${commentActivity.afterBody} IS NULL THEN NULL ELSE ${repoint(commentActivity.afterBody)} END`,
    })
    .where(
      and(
        eq(commentActivity.workspaceId, workspaceId),
        sql`(${commentActivity.beforeBody}::text LIKE ${pattern} OR ${commentActivity.afterBody}::text LIKE ${pattern})`,
      ),
    );

  await deleteAgent(tx, fromId);
  return true;
}

/** The person's agents in the workspaces they are a member of, to pick one for a client. */
export function agentOptions(queryable: Db | Transaction, userId: string) {
  return queryable
    .select({
      id: agents.id,
      workspaceId: agents.workspaceId,
      name: agents.name,
      subtitle: agents.subtitle,
      color: agents.color,
      icon: agents.icon,
      paused: agents.paused,
      // Spelled out: Drizzle leaves columns unqualified here, which the subquery would misread.
      tokenIds: sql<string[]>`array(
        SELECT "token"."id"::text FROM "mcp_tokens" AS "token"
        WHERE "token"."agent_id" = "agents"."id"
        ORDER BY "token"."created_at", "token"."id"
      )`,
    })
    .from(agents)
    .where(
      and(
        eq(agents.userId, userId),
        inArray(agents.workspaceId, memberWorkspaces(queryable, userId)),
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id));
}

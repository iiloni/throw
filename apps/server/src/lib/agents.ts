import type { AgentChoice } from '@throw/shared';
import { and, asc, eq, inArray, like, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { uuidv7 } from 'uuidv7';
import type { Db, Transaction } from '../db/client';
import { agents, commentActivity, comments, mcpTokens, taskActivity, webhooks } from '../db/schema';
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

/** The address a mention of an agent links to (`mentionLink` in `@throw/shared`). */
const mentionAddress = (agentId: string) => `throw-mention:agent:${agentId}`;

/**
 * Folds agent `fromId` into `intoId`, both the owner's in one workspace, in the caller's
 * transaction: its tokens join the target, what it wrote is attributed to the target,
 * mentions of it in comments (and in the change feed's copies of them) name the target, and
 * webhooks that followed its mentions follow the target's (THR-216). Then it is deleted. Returns false when either is not the owner's or they are in different
 * workspaces.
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

  await tx.update(mcpTokens).set({ agentId: intoId }).where(eq(mcpTokens.agentId, fromId));
  await tx
    .update(webhooks)
    .set({ mentionAgentId: intoId })
    .where(eq(webhooks.mentionAgentId, fromId));
  await tx
    .update(comments)
    .set({ viaAgentId: intoId })
    .where(and(eq(comments.workspaceId, workspaceId), eq(comments.viaAgentId, fromId)));
  await tx
    .update(taskActivity)
    .set({ viaAgentId: intoId })
    .where(and(eq(taskActivity.workspaceId, workspaceId), eq(taskActivity.viaAgentId, fromId)));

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

  await tx.delete(agents).where(eq(agents.id, fromId));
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

import { type AgentChange, changeStands, MAX_AGENT_CHANGES } from '@throw/shared';
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Db, Transaction } from '../db/client';
import { agentChanges, agents } from '../db/schema';
import type { McpActor } from './mcpCredential';
import { memberWorkspaces } from './workspaces';

type Target = 'webhook' | 'agent';
const targetColumn = { webhook: agentChanges.webhookId, agent: agentChanges.agentId };

/**
 * Notes what an agent changed about a webhook or an agent (THR-332), in the transaction that
 * changes it and holds its row, and forgets all but the latest few.
 */
export async function recordAgentChange(
  tx: Transaction,
  actor: McpActor,
  target: { kind: Target; id: string },
  fields: AgentChange['fields'],
) {
  const column = targetColumn[target.kind];
  await tx.insert(agentChanges).values({
    id: uuidv7(),
    workspaceId: actor.workspaceId,
    webhookId: target.kind === 'webhook' ? target.id : null,
    agentId: target.kind === 'agent' ? target.id : null,
    viaAgentId: actor.viaAgentId,
    viaAgentName: actor.agentName,
    viaTokenName: actor.viaTokenName,
    fields,
  });
  const kept = tx
    .select({ id: agentChanges.id })
    .from(agentChanges)
    .where(eq(column, target.id))
    .orderBy(desc(agentChanges.createdAt), desc(agentChanges.id))
    .limit(MAX_AGENT_CHANGES);
  await tx
    .delete(agentChanges)
    .where(and(eq(column, target.id), notInArray(agentChanges.id, kept)));
}

/**
 * Whether a change of an agent's can still be undone: the few kept have it, and every setting is
 * as it left it in `current`, whose row the caller holds.
 */
export async function undoable(
  tx: Transaction,
  userId: string,
  target: { kind: Target; id: string },
  changeId: string,
  current: object,
) {
  const [change] = await tx
    .select({ fields: agentChanges.fields })
    .from(agentChanges)
    .where(
      and(
        eq(agentChanges.id, changeId),
        eq(targetColumn[target.kind], target.id),
        inArray(agentChanges.workspaceId, memberWorkspaces(tx, userId)),
      ),
    );
  return change !== undefined && changeStands(change.fields, current);
}

/** The answer to an undo of a change that no longer stands. */
export const changedSince = {
  error: 'This was changed again since. Reload the page to see it as it is now.',
};

/**
 * What agents changed about some webhooks or agents, newest first, by their id. The caller has
 * already checked that they are the user's.
 */
export async function agentChangesOf(
  queryable: Db | Transaction,
  userId: string,
  kind: Target,
  ids: readonly string[],
): Promise<Map<string, AgentChange[]>> {
  const byTarget = new Map<string, AgentChange[]>();
  if (ids.length === 0) return byTarget;
  const column = targetColumn[kind];
  const rows = await queryable
    .select({
      id: agentChanges.id,
      targetId: sql<string>`${column}`,
      agentId: agentChanges.viaAgentId,
      agentName: sql<string>`coalesce(${agents.name}, ${agentChanges.viaAgentName})`,
      viaTokenName: agentChanges.viaTokenName,
      fields: agentChanges.fields,
      createdAt: agentChanges.createdAt,
    })
    .from(agentChanges)
    .leftJoin(agents, eq(agents.id, agentChanges.viaAgentId))
    .where(
      and(
        inArray(column, [...ids]),
        inArray(agentChanges.workspaceId, memberWorkspaces(queryable, userId)),
      ),
    )
    .orderBy(desc(agentChanges.createdAt), desc(agentChanges.id));
  for (const { targetId, agentId, agentName, createdAt, ...change } of rows)
    byTarget.set(targetId, [
      ...(byTarget.get(targetId) ?? []),
      {
        ...change,
        agent: { id: agentId, name: agentName },
        createdAt: createdAt.toISOString(),
      },
    ]);
  return byTarget;
}

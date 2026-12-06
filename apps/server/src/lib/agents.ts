import { and, eq, ne, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Transaction } from '../db/client';
import { agents, mcpTokens } from '../db/schema';

/**
 * The agent a new token connects as (docs/data-model.md, "Agent"): its owner's agent of that
 * name in the workspace, or a new one. Run in the transaction that inserts the token.
 *
 * The upsert locks the agent it returns until that transaction ends, so a rename of the
 * agent's only other token (`renameTokenAgent`) either waits and then sees this token, or
 * renames the agent first and this inserts a new one under the name.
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
 * Renames a token, taking its agent along while agents are named by their tokens (THR-201
 * names them apart): an agent whose only token this is takes the new name with it, so its
 * mentions keep pointing at the renamed connection. A token whose agent has others, or whose
 * owner already has an agent of the new name, moves to that name's agent instead. Run in a
 * transaction that has locked the token.
 */
export async function renameTokenAgent(
  tx: Transaction,
  token: { id: string; agentId: string; userId: string; workspaceId: string },
  name: string,
) {
  // Held, so a rename or new token beside this one cannot change the count below.
  const [agent] = await tx
    .select({ name: agents.name })
    .from(agents)
    .where(eq(agents.id, token.agentId))
    .for('update');
  if (agent?.name === name) return token.agentId;
  const [others, [taken]] = await Promise.all([
    tx
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(and(eq(mcpTokens.agentId, token.agentId), ne(mcpTokens.id, token.id)))
      .limit(1),
    tx
      .select({ id: agents.id })
      .from(agents)
      .where(
        and(
          eq(agents.workspaceId, token.workspaceId),
          eq(agents.userId, token.userId),
          eq(agents.name, name),
        ),
      ),
  ]);
  if (agent && others.length === 0 && !taken) {
    await tx.update(agents).set({ name }).where(eq(agents.id, token.agentId));
    return token.agentId;
  }
  const agentId =
    taken?.id ??
    (await agentFor(tx, { userId: token.userId, workspaceId: token.workspaceId, name }));
  await tx.update(mcpTokens).set({ agentId }).where(eq(mcpTokens.id, token.id));
  return agentId;
}

/** The agent behind a token, or null once the token is gone. */
export async function agentOfToken(tx: Pick<Transaction, 'select'>, tokenId: string) {
  const [row] = await tx
    .select({ agentId: mcpTokens.agentId })
    .from(mcpTokens)
    .where(eq(mcpTokens.id, tokenId));
  return row?.agentId ?? null;
}

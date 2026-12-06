import { and, eq } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Transaction } from '../db/client';
import { agents, mcpTokens } from '../db/schema';

/**
 * The agent a new token connects as (docs/data-model.md, "Agents"): its owner's agent of that
 * name in the workspace, or a new one. Run in the transaction that inserts the token.
 */
export async function agentFor(
  tx: Transaction,
  owner: { userId: string; workspaceId: string; name: string },
) {
  await tx
    .insert(agents)
    .values({ id: uuidv7(), ...owner })
    .onConflictDoNothing({ target: [agents.workspaceId, agents.userId, agents.name] });
  const [agent] = await tx
    .select({ id: agents.id })
    .from(agents)
    .where(
      and(
        eq(agents.workspaceId, owner.workspaceId),
        eq(agents.userId, owner.userId),
        eq(agents.name, owner.name),
      ),
    );
  return agent!.id;
}

/** The agent behind a token, or null once the token is gone. */
export async function agentOfToken(tx: Pick<Transaction, 'select'>, tokenId: string) {
  const [row] = await tx
    .select({ agentId: mcpTokens.agentId })
    .from(mcpTokens)
    .where(eq(mcpTokens.id, tokenId));
  return row?.agentId ?? null;
}

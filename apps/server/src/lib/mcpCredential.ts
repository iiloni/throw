import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { agents, mcpTokens } from '../db/schema';
import type { WriteActor } from './writeActor';

export type McpActor = Extract<WriteActor, { workspaceId: string }>;

/** What a presented credential is: an actor, a credential whose agent is paused, or nothing. */
export type McpCredential = McpActor | { paused: string; tokenId: string } | null;

/** The columns a verified credential reads, with its agent's. */
export const credentialColumns = {
  tokenId: mcpTokens.id,
  userId: mcpTokens.userId,
  workspaceId: mcpTokens.workspaceId,
  viaTokenName: mcpTokens.name,
  viaAgentId: mcpTokens.agentId,
  agentName: agents.name,
  paused: agents.paused,
  lastUsedAt: mcpTokens.lastUsedAt,
};

const USE_RESOLUTION_MS = 60_000;

/**
 * Turns a verified credential's row into an actor, or the name of its paused agent, and notes
 * when it was used, refused or not, so Settings shows a paused agent's client still calling.
 * The note is written at most once a minute, and after the response's work has its own
 * connection, so a busy client costs one small update a minute.
 */
export function credentialOf(row: {
  tokenId: string;
  userId: string;
  workspaceId: string;
  viaTokenName: string;
  viaAgentId: string;
  agentName: string;
  paused: boolean;
  lastUsedAt: Date | null;
}): McpCredential {
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() >= USE_RESOLUTION_MS) {
    void db
      .update(mcpTokens)
      .set({ lastUsedAt: sql`now()` })
      .where(
        and(
          eq(mcpTokens.id, row.tokenId),
          or(
            isNull(mcpTokens.lastUsedAt),
            lt(mcpTokens.lastUsedAt, sql`now() - interval '1 minute'`),
          ),
        ),
      )
      .catch(() => undefined);
  }
  if (row.paused) return { paused: row.agentName, tokenId: row.tokenId };
  const { tokenId, userId, workspaceId, viaTokenName, viaAgentId } = row;
  return { tokenId, userId, workspaceId, viaTokenName, viaAgentId };
}

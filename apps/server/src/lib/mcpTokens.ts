import { createHash, randomBytes } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { agents, mcpTokens } from '../db/schema';
import { verifyAccess } from '../mcpOauth/tokens';
import { type AgentGrantRequest, type CheckedGrant, checkGrant, writeGrant } from './agents';
import { credentialColumns, credentialOf, type McpCredential } from './mcpCredential';
import { memberWorkspaces } from './workspaces';

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function newMcpCredential() {
  const token = `throw_mcp_${randomBytes(32).toString('base64url')}`;
  return { token, digest: digest(token) };
}

export type { McpActor, McpCredential, SharedCredential } from './mcpCredential';

export async function verifyMcpToken(authorization: string | undefined): Promise<McpCredential> {
  const access = /^Bearer (throw_access_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '');
  if (access) return verifyAccess(access[1]!);
  const match = /^Bearer (throw_mcp_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '');
  if (!match) return null;
  const [credential] = await db
    .select(credentialColumns)
    .from(mcpTokens)
    .leftJoin(agents, eq(agents.id, mcpTokens.agentId))
    .where(
      and(
        eq(mcpTokens.digest, digest(match[1]!)),
        inArray(mcpTokens.workspaceId, memberWorkspaces(db, mcpTokens.userId)),
      ),
    );
  return credential ? credentialOf(credential) : null;
}

/** What the token routes return about a token. */
export const tokenMetadata = {
  id: mcpTokens.id,
  name: mcpTokens.name,
  workspaceId: mcpTokens.workspaceId,
  createdAt: mcpTokens.createdAt,
};

/**
 * Renames one of the person's static tokens or changes the agents it acts as, in one
 * transaction; an app (`kind: 'app'`, from its own route) only changes its agents. Null when
 * there is no such token, `no-agent` when the grant names an agent that is not the owner's in
 * its workspace.
 */
export function updateToken(
  userId: string,
  id: string,
  { kind, name, grant }: { kind: 'token' | 'app'; name?: string; grant: AgentGrantRequest },
) {
  return db.transaction(async (tx) => {
    const owned = and(
      eq(mcpTokens.id, id),
      eq(mcpTokens.userId, userId),
      kind === 'token' ? isNull(mcpTokens.clientId) : isNotNull(mcpTokens.clientId),
    );
    // Read first and locked only after the grant's agents: a merge locks agents and then the
    // tokens on them, so taking the token first could deadlock with it. A token's workspace
    // never changes, so the unlocked read is enough to check the grant against.
    const [token] = await tx
      .select({ id: mcpTokens.id, workspaceId: mcpTokens.workspaceId, name: mcpTokens.name })
      .from(mcpTokens)
      .where(owned);
    if (!token) return null;
    let checked: CheckedGrant | null = null;
    if (grant.agentScope !== undefined) {
      // Agents change only in a workspace the person still belongs to; a token left behind
      // can still be renamed or revoked.
      const [member] = await memberWorkspaces(tx, userId, token.workspaceId);
      if (!member) return null;
      checked = await checkGrant(
        tx,
        { userId, workspaceId: token.workspaceId, tokenName: name ?? token.name },
        grant,
      );
      if (!checked) return 'no-agent' as const;
    }
    const [locked] = await tx
      .select({ id: mcpTokens.id })
      .from(mcpTokens)
      .where(owned)
      .for('update');
    // Revoked meanwhile.
    if (!locked) return null;
    if (checked) await writeGrant(tx, token.id, checked);
    if (name !== undefined)
      await tx.update(mcpTokens).set({ name }).where(eq(mcpTokens.id, token.id));
    const [row] = await tx.select(tokenMetadata).from(mcpTokens).where(eq(mcpTokens.id, token.id));
    return row ?? null;
  });
}

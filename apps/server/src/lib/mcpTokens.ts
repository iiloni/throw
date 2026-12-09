import { createHash, randomBytes } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../db/client';
import { agents, mcpTokens } from '../db/schema';
import { verifyAccess } from '../mcpOauth/tokens';
import { credentialColumns, credentialOf, type McpCredential } from './mcpCredential';
import { memberWorkspaces } from './workspaces';

const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function newMcpCredential() {
  const token = `throw_mcp_${randomBytes(32).toString('base64url')}`;
  return { token, digest: digest(token) };
}

export type { McpActor, McpCredential } from './mcpCredential';

export async function verifyMcpToken(authorization: string | undefined): Promise<McpCredential> {
  const access = /^Bearer (throw_access_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '');
  if (access) return verifyAccess(access[1]!);
  const match = /^Bearer (throw_mcp_[A-Za-z0-9_-]{43})$/i.exec(authorization ?? '');
  if (!match) return null;
  const [credential] = await db
    .select(credentialColumns)
    .from(mcpTokens)
    .innerJoin(agents, eq(agents.id, mcpTokens.agentId))
    .where(
      and(
        eq(mcpTokens.digest, digest(match[1]!)),
        inArray(mcpTokens.workspaceId, memberWorkspaces(db, mcpTokens.userId)),
      ),
    );
  return credential ? credentialOf(credential) : null;
}

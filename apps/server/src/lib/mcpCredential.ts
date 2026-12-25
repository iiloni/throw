import type { AgentAccess, AgentScope, Color } from '@throw/shared';
import { and, asc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { agents, mcpTokenAgents, mcpTokens } from '../db/schema';
import { memberWorkspaces } from './workspaces';
import type { WriteActor } from './writeActor';

/**
 * What the agent behind a credential may do (THR-215), read with the credential on each
 * request: its tier, and the projects it reaches (null for every project in the workspace).
 */
export type AgentGrant = {
  agentName: string;
  access: AgentAccess;
  projectIds: readonly string[] | null;
};

/**
 * Who one MCP call acts as: the token's owner, through the token, as one agent. `sharedToken`
 * marks a token that several agents share (THR-237), whose own writes are the agent's.
 */
export type McpActor = Extract<WriteActor, { workspaceId: string }> &
  AgentGrant & { sharedToken?: true };

/**
 * A token several agents share (THR-237): each call names the agent it acts as, or acts as
 * the default agent when it has one. Its agents are read again on each call.
 */
export type SharedCredential = {
  tokenId: string;
  userId: string;
  workspaceId: string;
  viaTokenName: string;
  agentScope: Exclude<AgentScope, 'pinned'>;
  defaultAgentId: string | null;
};

/**
 * What a presented credential is: an actor, a shared token, a pinned token whose agent is
 * paused, or nothing.
 */
export type McpCredential =
  | McpActor
  | SharedCredential
  | { paused: string; tokenId: string }
  | null;

export const isShared = (credential: McpActor | SharedCredential): credential is SharedCredential =>
  'agentScope' in credential;

/** The columns a verified credential reads, with its agent's (left joined: a default's). */
export const credentialColumns = {
  tokenId: mcpTokens.id,
  userId: mcpTokens.userId,
  workspaceId: mcpTokens.workspaceId,
  viaTokenName: mcpTokens.name,
  viaAgentId: mcpTokens.agentId,
  agentScope: mcpTokens.agentScope,
  agentName: agents.name,
  paused: agents.paused,
  access: agents.access,
  projectScope: agents.projectScope,
  // Spelled out: Drizzle leaves columns unqualified here, which the subquery would misread.
  scopedProjectIds: sql<string[]>`array(
    SELECT "scope"."project_id"::text FROM "agent_project_scopes" AS "scope"
    WHERE "scope"."agent_id" = "agents"."id"
  )`,
  lastUsedAt: mcpTokens.lastUsedAt,
};

const USE_RESOLUTION_MS = 60_000;

type CredentialRow = {
  tokenId: string;
  userId: string;
  workspaceId: string;
  viaTokenName: string;
  viaAgentId: string | null;
  agentScope: AgentScope;
  agentName: string | null;
  paused: boolean | null;
  access: AgentAccess | null;
  projectScope: 'all' | 'selected' | null;
  scopedProjectIds: string[];
  lastUsedAt: Date | null;
};

/**
 * Turns a verified credential's row into an actor, a shared token, or the name of its paused
 * agent, and notes when it was used, refused or not, so Settings shows a paused agent's client
 * still calling. The note is written at most once a minute, and after the response's work has
 * its own connection, so a busy client costs one small update a minute.
 */
export function credentialOf(row: CredentialRow): McpCredential {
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
  return readCredential(row);
}

function readCredential(row: CredentialRow): McpCredential {
  const { tokenId, userId, workspaceId, viaTokenName, viaAgentId, agentName, access } = row;
  // A shared token's agents are checked on each call, not here: one paused agent does not
  // refuse the others.
  if (row.agentScope !== 'pinned')
    return {
      tokenId,
      userId,
      workspaceId,
      viaTokenName,
      agentScope: row.agentScope,
      defaultAgentId: viaAgentId,
    };
  // The check on `mcp_tokens` keeps a pinned token's agent; its join cannot come back empty.
  if (viaAgentId === null || agentName === null || access === null) return null;
  if (row.paused) return { paused: agentName, tokenId };
  return {
    tokenId,
    userId,
    workspaceId,
    viaTokenName,
    viaAgentId,
    agentName,
    access,
    projectIds: row.projectScope === 'all' ? null : row.scopedProjectIds,
  };
}

/** One agent a shared token may act as, as `list_agents` and `initialize` describe it. */
export type TokenAgent = {
  id: string;
  name: string;
  subtitle: string | null;
  color: Color | null;
  icon: string | null;
  instructions: string | null;
  paused: boolean;
  access: AgentAccess;
  projectScope: 'all' | 'selected';
  projectIds: string[] | null;
};

/**
 * The agents a shared token may act as, read fresh for each call: its owner's in its
 * workspace, all of them or its allowlist's. Never another person's or workspace's, whatever
 * the allowlist says.
 */
export async function tokenAgents(credential: SharedCredential): Promise<TokenAgent[]> {
  const rows = await db
    .select({
      id: agents.id,
      name: agents.name,
      subtitle: agents.subtitle,
      color: agents.color,
      icon: agents.icon,
      instructions: agents.instructions,
      paused: agents.paused,
      access: agents.access,
      projectScope: agents.projectScope,
      scopedProjectIds: credentialColumns.scopedProjectIds,
    })
    .from(agents)
    .where(
      and(
        eq(agents.userId, credential.userId),
        eq(agents.workspaceId, credential.workspaceId),
        credential.agentScope === 'all'
          ? undefined
          : sql`EXISTS (
              SELECT 1 FROM ${mcpTokenAgents}
              WHERE ${mcpTokenAgents.tokenId} = ${credential.tokenId}
                AND ${mcpTokenAgents.agentId} = ${agents.id}
            )`,
      ),
    )
    .orderBy(asc(agents.name), asc(agents.id));
  return rows.map(({ scopedProjectIds, ...agent }) => ({
    ...agent,
    projectIds: agent.projectScope === 'all' ? null : scopedProjectIds,
  }));
}

/** The default agent of a shared token, if it still is one of its agents. */
export const defaultAgent = (credential: SharedCredential, roster: readonly TokenAgent[]) =>
  roster.find(({ id }) => id === credential.defaultAgentId) ?? null;

function rosterHint(roster: readonly TokenAgent[]) {
  const names = roster.length ? roster.map(({ name }) => `“${name}”`).join(', ') : 'none';
  return `This connection can act as: ${names}. list_agents describes them.`;
}

/** Resolve only within the token's roster. Editing a role does not act as that agent. */
export function namedAgent(roster: readonly TokenAgent[], reference: string) {
  const wanted = reference.trim();
  const folded = wanted.toLowerCase();
  const byName = roster.filter(({ name }) => name.toLowerCase() === folded);
  const agent =
    roster.find(({ id }) => id === folded) ??
    byName.find(({ name }) => name === wanted) ??
    (byName.length === 1 ? byName[0] : undefined);
  return (
    agent ?? {
      refusal:
        byName.length > 1
          ? `Several of this connection’s agents are named “${wanted}” apart from case. Pass the id of the agent from list_agents.`
          : `This connection cannot act as “${wanted}”. ${rosterHint(roster)}`,
    }
  );
}

/**
 * The actor one call of a shared token acts as: the agent `asAgent` names among the token's,
 * by id or by name in any case (an exact name wins over one that differs only in case), or
 * its default. Otherwise a refusal that says how to call again.
 */
export function actAs(
  credential: SharedCredential,
  roster: readonly TokenAgent[],
  asAgent: string | undefined,
): McpActor | { refusal: string } {
  let agent: TokenAgent | null;
  if (asAgent === undefined) {
    agent = defaultAgent(credential, roster);
    if (!agent)
      return {
        refusal: `This connection is shared by several agents and has no default, so pass asAgent with the name or id of the agent this call acts as. ${rosterHint(roster)}`,
      };
  } else {
    const resolved = namedAgent(roster, asAgent);
    if ('refusal' in resolved) return resolved;
    agent = resolved;
  }
  if (agent.paused)
    return {
      refusal: `The agent “${agent.name}” is paused, so this connection cannot act as it until it is resumed in Throw’s Settings, under the workspace’s Agents. Only the people who use Throw can resume it. ${rosterHint(roster)}`,
    };
  return {
    tokenId: credential.tokenId,
    userId: credential.userId,
    workspaceId: credential.workspaceId,
    viaTokenName: credential.viaTokenName,
    viaAgentId: agent.id,
    agentName: agent.name,
    access: agent.access,
    projectIds: agent.projectIds,
    sharedToken: true,
  };
}

/**
 * What an agent may do now through a token, for something it was handed earlier, such as a link to
 * a file. Null once the token is revoked, or the agent is paused or no longer one of the token's. It does
 * not count as the token calling, which Settings shows.
 */
export async function currentActor(tokenId: string, agentId: string): Promise<McpActor | null> {
  const [row] = await db
    .select(credentialColumns)
    .from(mcpTokens)
    .leftJoin(agents, eq(agents.id, mcpTokens.agentId))
    .where(
      and(
        eq(mcpTokens.id, tokenId),
        inArray(mcpTokens.workspaceId, memberWorkspaces(db, mcpTokens.userId)),
      ),
    );
  const credential = row ? readCredential(row) : null;
  if (!credential || 'paused' in credential) return null;
  if (!isShared(credential)) return credential.viaAgentId === agentId ? credential : null;
  const acting = actAs(credential, await tokenAgents(credential), agentId);
  return 'refusal' in acting ? null : acting;
}

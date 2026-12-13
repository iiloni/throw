import {
  type CommentBody,
  type CommentMention,
  commentMentions,
  linkMentions,
  type Mentionable,
  type MentionNames,
  mayLinkMentions,
  mentionIndex,
  mentionNames,
} from '@throw/shared';
import { asc, eq, sql } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import { agents, mcpTokenAgents, mcpTokens, user, workspaceMembers } from '../db/schema';
import type { McpActor } from './mcpTokens';

type Queryable = Db | Transaction;

/**
 * Whether some token or app of the agent's owner in its workspace can act as it: pinned to it,
 * shared with it by a `selected` allowlist, or shared with all the owner's agents there
 * (THR-237), as `tokenAgents` reads them. A shared token's default alone does not count, since
 * it is only ever one of those. Revoking deletes the token, so every row left can still call.
 */
const canBeActedAs = sql<boolean>`EXISTS (
  SELECT 1 FROM ${mcpTokens}
  WHERE ${mcpTokens.userId} = ${agents.userId}
    AND ${mcpTokens.workspaceId} = ${agents.workspaceId}
    AND (
      (${mcpTokens.agentScope} = 'pinned' AND ${mcpTokens.agentId} = ${agents.id})
      OR ${mcpTokens.agentScope} = 'all'
      OR (${mcpTokens.agentScope} = 'selected' AND EXISTS (
        SELECT 1 FROM ${mcpTokenAgents}
        WHERE ${mcpTokenAgents.tokenId} = ${mcpTokens.id}
          AND ${mcpTokenAgents.agentId} = ${agents.id}
      ))
    )
)`;

/**
 * Who a comment in `workspaceId` can mention (docs/data-model.md, "Mentions"): its members by
 * account name, and every member's agents, connected or paused or not, with how they look.
 * The caller has already checked that the workspace is theirs.
 */
export async function workspaceMentionables(
  queryable: Queryable,
  workspaceId: string,
): Promise<Mentionable[]> {
  const [people, workspaceAgents] = await Promise.all([
    queryable
      .select({ id: user.id, name: user.name })
      .from(workspaceMembers)
      .innerJoin(user, eq(user.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId))
      .orderBy(asc(workspaceMembers.createdAt), asc(user.id)),
    queryable
      .select({
        id: agents.id,
        name: agents.name,
        subtitle: agents.subtitle,
        color: agents.color,
        icon: agents.icon,
        paused: agents.paused,
        connected: canBeActedAs,
      })
      .from(agents)
      .innerJoin(
        workspaceMembers,
        sql`${workspaceMembers.workspaceId} = ${agents.workspaceId} AND ${workspaceMembers.userId} = ${agents.userId}`,
      )
      .where(eq(agents.workspaceId, workspaceId))
      .orderBy(asc(agents.name), asc(agents.id)),
  ]);
  return [
    ...people.map(({ id, name }) => ({ kind: 'person' as const, id, name, connected: true })),
    ...workspaceAgents.map((agent) => ({ kind: 'agent' as const, ...agent })),
  ].filter(({ name }) => name.trim().length > 0);
}

/**
 * The names of the workspace's participants now, read once and only when a body mentions
 * someone. A mention of anyone else keeps the name it was written with.
 */
async function namesFor(
  queryable: Queryable,
  workspaceId: string,
  bodies: readonly (CommentBody | null)[],
): Promise<MentionNames | undefined> {
  const mentioning = bodies.some((body) => body && commentMentions(body).length > 0);
  return mentioning ? mentionNames(await workspaceMentionables(queryable, workspaceId)) : undefined;
}

/** Who each body mentions, by id and with their names now. */
export async function mentionsIn(
  queryable: Queryable,
  workspaceId: string,
  bodies: readonly CommentBody[],
): Promise<{ mentions: CommentMention[][]; names: MentionNames | undefined }> {
  const names = await namesFor(queryable, workspaceId, bodies);
  return { mentions: bodies.map((body) => commentMentions(body, names)), names };
}

/** Turns an agent's typed `@Name`s into mentions of the one participant each names. */
export async function linkTypedMentions(
  queryable: Queryable,
  workspaceId: string,
  body: CommentBody,
): Promise<CommentBody> {
  if (!mayLinkMentions(body)) return body;
  return linkMentions(body, mentionIndex(await workspaceMentionables(queryable, workspaceId)));
}

/** Whether a comment's mentions include the agent the actor's token acts as. */
export function mentionsYou(actor: McpActor) {
  return (list: readonly CommentMention[]) =>
    list.some((mention) => mention.kind === 'agent' && mention.id === actor.viaAgentId);
}

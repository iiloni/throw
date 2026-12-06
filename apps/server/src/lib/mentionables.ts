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
import { agents, mcpTokens, user, workspaceMembers } from '../db/schema';
import { agentOfToken } from './agents';
import type { McpActor } from './mcpTokens';

type Queryable = Db | Transaction;

/**
 * Who a comment in `workspaceId` can mention (docs/data-model.md, "Mentions"): its members by
 * account name, and every member's agents, connected or not. The caller has already checked
 * that the workspace is theirs.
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
        connected: sql<boolean>`EXISTS (SELECT 1 FROM ${mcpTokens} WHERE ${mcpTokens.agentId} = ${agents.id})`,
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

/**
 * Whether a comment's mentions include the agent behind the actor's token. The agent is looked
 * up once, and only when some of `mentions` name an agent.
 */
export async function mentionsYou(
  queryable: Queryable,
  actor: McpActor,
  mentions: readonly (readonly CommentMention[])[],
) {
  const agentId = mentions.some((list) => list.some(({ kind }) => kind === 'agent'))
    ? await agentOfToken(queryable, actor.tokenId)
    : null;
  return (list: readonly CommentMention[]) =>
    agentId !== null && list.some((mention) => mention.kind === 'agent' && mention.id === agentId);
}

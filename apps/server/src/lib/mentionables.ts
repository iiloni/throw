import {
  type CommentBody,
  commentMentions,
  commentTextBlocks,
  type Mentionable,
  mentionIndex,
} from '@throw/shared';
import { asc, eq } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import { mcpTokens, user, workspaceMembers } from '../db/schema';

/**
 * Who a comment in `workspaceId` can mention (docs/data-model.md, "Mentions"): its members by
 * account name, and its agents by the names of the MCP tokens they connect with, whoever owns
 * them. The caller has already checked that the workspace is theirs.
 */
export async function workspaceMentionables(
  queryable: Db | Transaction,
  workspaceId: string,
): Promise<Mentionable[]> {
  const [people, agents] = await Promise.all([
    queryable
      .select({ userId: user.id, name: user.name })
      .from(workspaceMembers)
      .innerJoin(user, eq(user.id, workspaceMembers.userId))
      .where(eq(workspaceMembers.workspaceId, workspaceId))
      .orderBy(asc(workspaceMembers.createdAt), asc(user.id)),
    queryable
      .selectDistinct({ name: mcpTokens.name })
      .from(mcpTokens)
      .where(eq(mcpTokens.workspaceId, workspaceId))
      .orderBy(asc(mcpTokens.name)),
  ]);
  return [
    ...people.map(({ userId, name }) => ({ kind: 'person' as const, name, userId })),
    ...agents.map(({ name }) => ({ kind: 'agent' as const, name, userId: null })),
  ].filter(({ name }) => name.trim().length > 0);
}

/** Whether a comment holds an `@` at all, so most comments skip reading the participants. */
export const mayMention = (body: CommentBody) =>
  commentTextBlocks(body).some((text) => text.includes('@'));

/** The participants each body mentions, reading the workspace's names once and only if needed. */
export async function mentionsIn(
  queryable: Db | Transaction,
  workspaceId: string,
  bodies: readonly CommentBody[],
) {
  if (!bodies.some(mayMention)) return bodies.map(() => []);
  const index = mentionIndex(await workspaceMentionables(queryable, workspaceId));
  return bodies.map((body) => commentMentions(body, index));
}

import type { CreateCommentReaction } from '@throw/shared';
import { and, eq, getTableColumns, inArray, isNull } from 'drizzle-orm';
import { db, type Transaction } from '../db/client';
import { commentReactions, comments, tasks } from '../db/schema';
import { lastWriter } from './lastWriter';
import { currentTxid } from './txid';
import { memberWorkspaces } from './workspaces';
import type { WriteActor } from './writeActor';

type ReactionRow = typeof commentReactions.$inferSelect;

/**
 * Reactions are acknowledgements, not changes: they write no history, no change-feed entry
 * and no webhook (docs/data-model.md, "Comment reaction"). An agent that reacts to say it has
 * read a comment therefore never wakes another agent, or itself, with that reaction.
 */

/**
 * The reactor's own reactions: a person's on a device, or that person's through one token as
 * one agent, so agents sharing a token each hold their own (THR-237).
 */
const sameReactor = (actor: WriteActor) =>
  and(
    eq(commentReactions.userId, actor.userId),
    actor.tokenId
      ? and(
          eq(commentReactions.viaTokenId, actor.tokenId),
          eq(commentReactions.viaAgentId, actor.viaAgentId),
        )
      : and(isNull(commentReactions.viaTokenId), isNull(commentReactions.viaAgentId)),
  );

/** Whether a reaction row is the actor's own, as `sameReactor` selects them. */
const isReactor = (
  row: { userId: string; viaTokenId: string | null; viaAgentId: string | null },
  actor: WriteActor,
) =>
  row.userId === actor.userId &&
  row.viaTokenId === (actor.tokenId ?? null) &&
  row.viaAgentId === (actor.viaAgentId ?? null);

/**
 * The comment, held, if the actor can reach it. A purge locks the task and cascades to its
 * comments and their reactions, so the task is taken first, as comment writes take it.
 */
async function holdComment(tx: Transaction, actor: WriteActor, commentId: string) {
  const workspace = memberWorkspaces(tx, actor.userId, actor.workspaceId);
  const [task] = await tx
    .select({ id: tasks.id })
    .from(comments)
    .innerJoin(
      tasks,
      and(eq(tasks.id, comments.taskId), eq(tasks.workspaceId, comments.workspaceId)),
    )
    .where(and(eq(comments.id, commentId), inArray(comments.workspaceId, workspace)))
    .for('key share', { of: tasks });
  if (!task) return undefined;
  const [comment] = await tx
    .select({
      id: comments.id,
      workspaceId: comments.workspaceId,
      projectId: comments.projectId,
      taskId: comments.taskId,
    })
    .from(comments)
    .where(
      and(
        eq(comments.id, commentId),
        eq(comments.taskId, task.id),
        inArray(comments.workspaceId, workspace),
      ),
    )
    .for('key share', { of: comments });
  return comment;
}

export type AddReactionResult =
  | { txid: number; reaction: ReactionRow }
  /**
   * A replay of this reaction, or the same emoji the actor already holds under another id. Only the
   * first has its transaction named, since no row with the other's id will ever stream.
   */
  | { txid: null; appliedTxid?: number; reaction: ReactionRow }
  | 'not-found'
  | 'taken';

/**
 * Puts the actor's emoji on a comment. Resent with its id it answers as before; an emoji the
 * actor already holds on the comment (two devices offline, or an agent asking twice) changes
 * nothing and answers the reaction that holds it.
 */
export function addCommentReaction(
  actor: WriteActor,
  input: CreateCommentReaction,
): Promise<AddReactionResult> {
  return db.transaction(async (tx) => {
    const comment = await holdComment(tx, actor, input.commentId);
    if (!comment) return 'not-found';
    const [inserted] = await tx
      .insert(commentReactions)
      .values({
        id: input.id,
        workspaceId: comment.workspaceId,
        projectId: comment.projectId,
        taskId: comment.taskId,
        commentId: comment.id,
        userId: actor.userId,
        viaTokenId: actor.tokenId ?? null,
        viaTokenName: actor.viaTokenName ?? null,
        viaAgentId: actor.viaAgentId ?? null,
        emoji: input.emoji,
      })
      // Either the id or the reactor's emoji on this comment.
      .onConflictDoNothing()
      .returning();
    if (inserted) return { txid: await currentTxid(tx), reaction: inserted };

    const [found] = await tx
      .select({ ...getTableColumns(commentReactions), appliedTxid: lastWriter(commentReactions) })
      .from(commentReactions)
      .where(eq(commentReactions.id, input.id));
    if (found) {
      const { appliedTxid, ...byId } = found;
      const same =
        byId.commentId === input.commentId && byId.emoji === input.emoji && isReactor(byId, actor);
      return same ? { txid: null, appliedTxid, reaction: byId } : 'taken';
    }
    const [held] = await tx
      .select()
      .from(commentReactions)
      .where(
        and(
          eq(commentReactions.commentId, input.commentId),
          eq(commentReactions.emoji, input.emoji),
          sameReactor(actor),
        ),
      );
    // The holder went between the insert and this read; the retry will insert.
    if (!held) throw new Error('Reaction conflict changed while it was read');
    return { txid: null, reaction: held };
  });
}

/**
 * Takes one of the actor's reactions off its comment. One already gone or out of reach answers
 * null, so a replayed removal changes nothing. Another reactor's is refused.
 */
export function removeCommentReaction(actor: WriteActor, id: string) {
  return db.transaction(async (tx) => {
    const [found] = await tx
      .select({
        commentId: commentReactions.commentId,
        userId: commentReactions.userId,
        viaTokenId: commentReactions.viaTokenId,
        viaAgentId: commentReactions.viaAgentId,
      })
      .from(commentReactions)
      .where(
        and(
          eq(commentReactions.id, id),
          inArray(
            commentReactions.workspaceId,
            memberWorkspaces(tx, actor.userId, actor.workspaceId),
          ),
        ),
      );
    if (!found) return null;
    if (!isReactor(found, actor)) return 'not-reactor';
    if (!(await holdComment(tx, actor, found.commentId))) return null;
    const [removed] = await tx
      .delete(commentReactions)
      .where(and(eq(commentReactions.id, id), sameReactor(actor)))
      .returning({ id: commentReactions.id });
    return removed ? currentTxid(tx) : null;
  });
}

/** The actor's reaction holding `emoji` on a comment, if any. */
export async function findCommentReaction(actor: WriteActor, commentId: string, emoji: string) {
  const [row] = await db
    .select({ id: commentReactions.id })
    .from(commentReactions)
    .where(
      and(
        eq(commentReactions.commentId, commentId),
        eq(commentReactions.emoji, emoji),
        sameReactor(actor),
        inArray(
          commentReactions.workspaceId,
          memberWorkspaces(db, actor.userId, actor.workspaceId),
        ),
      ),
    );
  return row?.id ?? null;
}

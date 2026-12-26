import { isDeepStrictEqual } from 'node:util';
import { type CommentBody, type CreateComment, commentMentions, mentionKey } from '@throw/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { db, type Transaction } from '../db/client';
import { commentActivity, comments, tasks } from '../db/schema';
import { trackLinks } from '../linkPreviews';
import { notifyTask } from '../notifications/write';
import { enqueueWebhooks } from '../webhooks/enqueue';
import { appliedIn } from './lastWriter';
import { mentionsIn } from './mentionables';
import { currentTxid } from './txid';
import { memberWorkspaces } from './workspaces';
import type { WriteActor } from './writeActor';

/**
 * Writes a comment. A reply's comment must be on the same task (`reply-elsewhere`). One that
 * is not there, deleted while the reply waited in an outbox, leaves a plain comment, as its
 * deletion would have; `strictReply` (MCP, which is online) refuses it instead.
 */
export function createComment(
  actor: WriteActor,
  { replyToId, ...body }: CreateComment,
  { strictReply = false } = {},
) {
  const { userId, workspaceId, viaTokenName, tokenId, viaAgentId } = actor;
  return db.transaction(async (tx) => {
    const replayed = () => appliedIn(tx, comments, eq(comments.id, body.id));
    // A purge cannot remove the task between this read and the insert.
    const [task] = await tx
      .select({ workspaceId: tasks.workspaceId, projectId: tasks.projectId, number: tasks.number })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, body.taskId),
          inArray(tasks.workspaceId, memberWorkspaces(tx, userId, workspaceId)),
        ),
      )
      .for('key share', { of: tasks });
    if (!task) return 'not-found';
    const { number, ...scope } = task;
    let reply: { id: string; agentId: string | null; userId: string | null } | null = null;
    if (replyToId) {
      // Held until the insert, so its deletion waits for the reply or clears it after.
      const [target] = await tx
        .select({
          taskId: comments.taskId,
          viaAgentId: comments.viaAgentId,
          userId: comments.userId,
          viaTokenId: comments.viaTokenId,
        })
        .from(comments)
        .where(
          and(
            eq(comments.id, replyToId),
            inArray(comments.workspaceId, memberWorkspaces(tx, userId, workspaceId)),
          ),
        )
        .for('key share');
      if (target && target.taskId !== body.taskId) return 'reply-elsewhere';
      if (!target && strictReply) {
        // A retry of a reply that was written, whose target has gone since, is a replay.
        const [written] = await tx
          .select({ taskId: comments.taskId })
          .from(comments)
          .where(eq(comments.id, body.id));
        return written?.taskId === body.taskId ? replayed() : 'reply-not-found';
      }
      reply = target
        ? {
            id: replyToId,
            agentId: target.viaAgentId,
            userId: target.viaTokenId || target.viaAgentId ? null : target.userId,
          }
        : null;
    }
    // Concurrent retries can both hold key-share on the task. The comment's id
    // arbitrates the insert, and a replay never changes its timestamp or author.
    const [inserted] = await tx
      .insert(comments)
      .values({
        ...body,
        ...scope,
        replyToId: reply?.id ?? null,
        userId,
        viaTokenName,
        viaTokenId: tokenId,
        viaAgentId,
        createdAt: sql`clock_timestamp()`,
      })
      .onConflictDoNothing({ target: comments.id })
      .returning();
    if (inserted) {
      await tx.insert(commentActivity).values({
        id: uuidv7(),
        workspaceId: inserted.workspaceId,
        projectId: inserted.projectId,
        taskId: inserted.taskId,
        commentId: inserted.id,
        kind: 'created',
        afterBody: inserted.body,
        userId,
        viaTokenName,
        viaTokenId: tokenId,
        viaAgentId,
        txid: inserted.txid,
        createdAt: inserted.createdAt,
      });
      await announceComment(
        tx,
        actor,
        'created',
        {
          ...inserted,
          number,
          replyToAgentId: reply?.agentId ?? null,
          replyToUserId: reply?.userId,
        },
        null,
        inserted.body,
      );
      await trackLinks(tx, inserted.workspaceId, [inserted.body]);
      return { txid: await currentTxid(tx) };
    }
    const [existing] = await tx
      .select({ taskId: comments.taskId })
      .from(comments)
      .where(eq(comments.id, body.id));
    return existing?.taskId === body.taskId ? replayed() : 'taken';
  });
}

/**
 * When a write was applied, read under its lock. `now()` is when the transaction started, so
 * a write that waited for another would be dated before it.
 */
const appliedAt = sql`clock_timestamp()`;

/** An edit only wakes people and agents newly named in the comment. */
function newlyMentioned(before: CommentBody | null, after: CommentBody | null) {
  const added: { person: string[]; agent: string[] } = { person: [], agent: [] };
  if (!after) return added;
  const earlier = new Set(before ? commentMentions(before).map(mentionKey) : []);
  for (const mention of commentMentions(after)) {
    if (!earlier.has(mentionKey(mention))) added[mention.kind].push(mention.id);
  }
  return added;
}

async function announceComment(
  tx: Transaction,
  actor: WriteActor,
  kind: 'created' | 'updated' | 'deleted',
  comment: {
    id: string;
    workspaceId: string;
    projectId: string;
    taskId: string;
    number: number;
    replyToId: string | null;
    /** Who wrote the comment a new one replies to, read with it; read later for an edit. */
    replyToAgentId?: string | null;
    replyToUserId?: string | null;
  },
  /** The body before the change; none for a new comment. */
  before: CommentBody | null,
  /** The body after the change; none for a deletion. */
  body: CommentBody | null,
) {
  const added = newlyMentioned(before, body);
  await enqueueWebhooks(tx, actor, {
    event: `comment.${kind}`,
    workspaceId: comment.workspaceId,
    projectId: comment.projectId,
    entityType: 'comment',
    kind,
    taskId: comment.taskId,
    taskNumber: comment.number,
    mentionedAgentIds: added.agent,
    // Only a new reply wakes the agent it answers (THR-251): editing it later does not again.
    repliedAgentId: kind === 'created' ? comment.replyToAgentId : null,
    // Names only, never text (ADR 0015): enough for an agent to tell it is being asked.
    comment: async () =>
      body === null
        ? { id: comment.id }
        : {
            id: comment.id,
            replyToId: comment.replyToId,
            replyToAgentId:
              comment.replyToAgentId === undefined
                ? await replyAgent(tx, comment)
                : comment.replyToAgentId,
            mentions: (await mentionsIn(tx, comment.workspaceId, [body])).mentions[0]!,
          },
  });
  if (kind === 'created' || added.person.length) {
    await notifyTask(tx, actor, comment.taskId, {
      kind: 'comment',
      commentId: comment.id,
      created: kind === 'created',
      mentioned: added.person,
      repliedTo: comment.replyToUserId,
    });
  }
}

/** The agent who wrote the comment this one replies to, while it exists. */
async function replyAgent(
  tx: Transaction,
  comment: { workspaceId: string; replyToId: string | null },
) {
  if (!comment.replyToId) return null;
  const [target] = await tx
    .select({ viaAgentId: comments.viaAgentId })
    .from(comments)
    .where(and(eq(comments.id, comment.replyToId), eq(comments.workspaceId, comment.workspaceId)));
  return target?.viaAgentId ?? null;
}

/** The comment, locked, if the user can reach it. */
async function lockComment(tx: Transaction, actor: WriteActor, id: string) {
  const workspace = memberWorkspaces(tx, actor.userId, actor.workspaceId);
  // A purge locks the task and cascades to comments. Take the same order before inserting
  // history, whose task foreign key also needs a lock on the task.
  const [task] = await tx
    .select({ id: tasks.id, number: tasks.number })
    .from(comments)
    .innerJoin(
      tasks,
      and(eq(tasks.id, comments.taskId), eq(tasks.workspaceId, comments.workspaceId)),
    )
    .where(and(eq(comments.id, id), inArray(comments.workspaceId, workspace)))
    .for('key share', { of: tasks });
  if (!task) return undefined;

  const [comment] = await tx
    .select()
    .from(comments)
    .where(
      and(
        eq(comments.id, id),
        eq(comments.taskId, task.id),
        inArray(comments.workspaceId, workspace),
      ),
    )
    .for('update', { of: comments });
  return comment && { ...comment, number: task.number };
}

async function recordCommentEdit(
  tx: Transaction,
  actor: WriteActor,
  comment: typeof comments.$inferSelect & { number: number },
  body: CommentBody | null,
) {
  await announceComment(
    tx,
    actor,
    body === null ? 'deleted' : 'updated',
    comment,
    comment.body,
    body,
  );
  return tx.insert(commentActivity).values({
    id: uuidv7(),
    workspaceId: comment.workspaceId,
    projectId: comment.projectId,
    taskId: comment.taskId,
    commentId: comment.id,
    kind: body === null ? 'deleted' : 'updated',
    beforeBody: comment.body,
    afterBody: body,
    userId: actor.userId,
    viaTokenName: actor.viaTokenName,
    viaTokenId: actor.tokenId,
    viaAgentId: actor.viaAgentId,
  });
}

export function updateComment(actor: WriteActor, id: string, body: CommentBody) {
  return db.transaction(async (tx) => {
    const comment = await lockComment(tx, actor, id);
    if (!comment) return 'not-found';
    if (comment.userId !== actor.userId) return 'not-author';
    if (isDeepStrictEqual(comment.body, body))
      return appliedIn(tx, comments, eq(comments.id, comment.id));
    await tx.update(comments).set({ body, editedAt: appliedAt }).where(eq(comments.id, id));
    await recordCommentEdit(tx, actor, comment, body);
    await trackLinks(tx, comment.workspaceId, [body]);
    return { txid: await currentTxid(tx) };
  });
}

export function deleteComment(actor: WriteActor, id: string) {
  return db.transaction(async (tx) => {
    const comment = await lockComment(tx, actor, id);
    if (!comment) return null;
    if (comment.userId !== actor.userId) return 'not-author';
    await tx.delete(comments).where(eq(comments.id, id));
    await recordCommentEdit(tx, actor, comment, null);
    return currentTxid(tx);
  });
}

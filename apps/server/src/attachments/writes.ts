import { rename, rm } from 'node:fs/promises';
import {
  type AttachmentState,
  attachmentKind,
  attachmentTypeAllowed,
  type CreateAttachment,
} from '@throw/shared';
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db, type Transaction } from '../db/client';
import { attachments, comments, tasks } from '../db/schema';
import { env } from '../env';
import { appliedIn } from '../lib/lastWriter';
import { currentTxid } from '../lib/txid';
import { memberWorkspaces } from '../lib/workspaces';
import { inspectMedia } from './media';
import {
  AttachmentError,
  bringBack,
  originalPath,
  partPath,
  previewPath,
  receiveFile,
  requireDirectory,
  requireStorage,
  setAside,
  syncDir,
} from './storage';

const MIB = 1024 * 1024;
export const maxAttachmentBytes = () => env.ATTACHMENT_MAX_MB * MIB;
/** Null without a quota. */
export const attachmentQuotaBytes = () =>
  env.ATTACHMENT_QUOTA_MB > 0 ? env.ATTACHMENT_QUOTA_MB * MIB : null;

export type AttachmentRow = typeof attachments.$inferSelect;
export type AttachmentWriteResult = { txid: number | null; state: AttachmentState };

const stateOf = (row: Pick<AttachmentRow, 'status' | 'deletedAt'>): AttachmentState =>
  row.deletedAt ? 'removed' : row.status;

/** An attachment the user can reach, by id. */
const reachable = (queryable: typeof db | Transaction, userId: string, id: string) =>
  and(
    eq(attachments.id, id),
    inArray(attachments.workspaceId, memberWorkspaces(queryable, userId)),
  );

/**
 * Held while a file's place on disk is changed to match its row, so that an upload, a removal,
 * an undo and the sweep never work on one file at once.
 */
export const lockFile = (tx: Transaction, id: string) =>
  tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`attachment:${id}`}, 0))`);

/** What a workspace's attachments add up to. Uploads still under way hold their place. */
export async function usedBytes(queryable: typeof db | Transaction, workspaceId: string) {
  const [row] = await queryable
    .select({ bytes: sql<string>`coalesce(sum(${attachments.size}), 0)` })
    .from(attachments)
    .where(and(eq(attachments.workspaceId, workspaceId), isNull(attachments.deletedAt)));
  return Number(row?.bytes ?? 0);
}

/**
 * Lets one write at a time add to a workspace's files, so two cannot both take its last room.
 * Taken before any row lock: a write that waited for it while holding a task could deadlock
 * with a purge of that task.
 */
const lockQuota = (tx: Transaction, workspaceId: string) =>
  tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`attachment-quota:${workspaceId}`}, 0))`,
  );

async function requireQuota(tx: Transaction, workspaceId: string, size: number) {
  const quota = attachmentQuotaBytes();
  if (quota !== null && (await usedBytes(tx, workspaceId)) + size > quota)
    throw new AttachmentError('QUOTA_FULL', 'This workspace has no room left for attachments.');
}

/**
 * Announces a file: its row syncs as `pending` until the bytes arrive. A replay answers where
 * the file stands now and changes nothing, whatever the limits have become since.
 */
export async function createAttachment(
  userId: string,
  input: CreateAttachment,
): Promise<AttachmentWriteResult | 'no-task' | 'no-comment' | 'not-author' | 'taken'> {
  const [task] = await db
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .where(
      and(eq(tasks.id, input.taskId), inArray(tasks.workspaceId, memberWorkspaces(db, userId))),
    );
  if (!task) return 'no-task';

  const replay = async (queryable: typeof db | Transaction) => {
    const [row] = await queryable.select().from(attachments).where(eq(attachments.id, input.id));
    if (!row) return null;
    const same =
      row.userId === userId &&
      row.taskId === input.taskId &&
      row.commentId === input.commentId &&
      row.mimeType === input.mimeType &&
      row.size === input.size;
    return same ? { txid: null, state: stateOf(row) } : ('taken' as const);
  };
  const before = await replay(db);
  if (before) return before;

  if (input.size > maxAttachmentBytes())
    throw new AttachmentError(
      'TOO_LARGE',
      `Files on this server can be up to ${env.ATTACHMENT_MAX_MB} MB.`,
    );
  if (!attachmentTypeAllowed(input.mimeType, env.ATTACHMENT_TYPES))
    throw new AttachmentError('TYPE_REFUSED', 'This server does not take files of this type.');
  await requireStorage(input.size);

  return db.transaction(async (tx) => {
    await lockQuota(tx, task.workspaceId);
    // Held until the insert, so a purge cannot take the task or comment from under it.
    const [parent] = await tx
      .select({ workspaceId: tasks.workspaceId, projectId: tasks.projectId })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), inArray(tasks.workspaceId, memberWorkspaces(tx, userId))),
      )
      .for('key share', { of: tasks });
    if (!parent) return 'no-task';
    if (input.commentId) {
      const [comment] = await tx
        .select({ taskId: comments.taskId, userId: comments.userId })
        .from(comments)
        .where(and(eq(comments.id, input.commentId), eq(comments.taskId, input.taskId)))
        .for('key share');
      if (!comment) return 'no-comment';
      // As with its text, only the author changes what a comment holds.
      if (comment.userId !== userId) return 'not-author';
    }
    const [added] = await tx
      .insert(attachments)
      .values({ ...input, ...parent, userId, kind: attachmentKind(input.mimeType) })
      .onConflictDoNothing({ target: attachments.id })
      .returning({ id: attachments.id });
    // The same request, sent twice at once.
    if (!added) return (await replay(tx)) ?? 'taken';
    await requireQuota(tx, parent.workspaceId, 0);
    return { txid: await currentTxid(tx), state: 'pending' };
  });
}

/** The user's own attachment, to upload. `not-uploader` is someone else's in their workspace. */
export async function findUpload(userId: string, id: string) {
  const [row] = await db
    .select()
    .from(attachments)
    .where(reachable(db, userId, id));
  if (!row) return 'not-found';
  return row.userId === userId ? { ...row, state: stateOf(row) } : 'not-uploader';
}

/**
 * Takes an attachment's bytes. The file and its preview are finished beside their places and
 * moved there with the row's lock held, so a file is `ready` only with every byte on disk, a
 * second upload at the same time cannot replace it, and one that was removed or purged while
 * it uploaded leaves nothing behind.
 */
export async function uploadAttachment(
  row: AttachmentRow,
  userId: string,
  body: ReadableStream<Uint8Array>,
): Promise<AttachmentWriteResult | 'not-found'> {
  const part = await receiveFile(row.id, body, row.size);
  const preview = partPath(row.id);
  try {
    const info = await inspectMedia(part, row.kind, preview);
    return await db.transaction(async (tx) => {
      await lockFile(tx, row.id);
      const [current] = await tx
        .select()
        .from(attachments)
        .where(reachable(tx, userId, row.id))
        .for('update', { of: attachments });
      if (!current) return 'not-found';
      if (stateOf(current) !== 'pending') return { txid: null, state: stateOf(current) };
      await rename(part, originalPath(row.id));
      if (info.hasPreview) await rename(preview, previewPath(row.id));
      await syncDir();
      await tx
        .update(attachments)
        .set({ ...info, status: 'ready' })
        .where(eq(attachments.id, row.id));
      return { txid: await currentTxid(tx), state: 'ready' };
    });
  } finally {
    await rm(part, { force: true });
    await rm(preview, { force: true });
  }
}

/** The attachment, locked, if the user may change it: a comment's are its author's. */
async function lockForChange(tx: Transaction, userId: string, id: string) {
  const [row] = await tx
    .select()
    .from(attachments)
    .where(reachable(tx, userId, id))
    .for('update', { of: attachments });
  if (!row) return 'not-found';
  if (row.commentId) {
    const [comment] = await tx
      .select({ userId: comments.userId })
      .from(comments)
      .where(eq(comments.id, row.commentId));
    if (comment?.userId !== userId) return 'not-author';
  }
  return row;
}

export function renameAttachment(userId: string, id: string, name: string) {
  return db.transaction(async (tx) => {
    const row = await lockForChange(tx, userId, id);
    if (typeof row === 'string') return row;
    if (row.deletedAt) return 'not-found';
    if (row.name === name) return appliedIn(tx, attachments, eq(attachments.id, id));
    await tx.update(attachments).set({ name }).where(eq(attachments.id, id));
    return { txid: await currentTxid(tx) };
  });
}

/**
 * Removes an attachment, or cancels its upload. Its row stays as a tombstone, and its file is
 * set aside for a while (`KEEP_REMOVED_MS`), which `restoreAttachment` undoes.
 */
export async function removeAttachment(userId: string, id: string) {
  const result = await db.transaction(async (tx) => {
    const row = await lockForChange(tx, userId, id);
    if (typeof row === 'string') return row;
    if (row.deletedAt) return null;
    await tx.update(attachments).set({ deletedAt: sql`now()` }).where(eq(attachments.id, id));
    return currentTxid(tx);
  });
  // The removal stands whatever the disk says; the sweep tries again.
  if (typeof result === 'number')
    await setAsideUnused(id).catch((error: unknown) =>
      console.error('Could not set a removed attachment aside', error),
    );
  return result;
}

/** Undoes a removal, while the file is still here and the workspace has room for it. */
export async function restoreAttachment(
  userId: string,
  id: string,
): Promise<AttachmentWriteResult | 'not-found' | 'not-author' | 'gone'> {
  const [found] = await db
    .select({ workspaceId: attachments.workspaceId })
    .from(attachments)
    .where(reachable(db, userId, id));
  if (!found) return 'not-found';
  return db.transaction(async (tx) => {
    await lockQuota(tx, found.workspaceId);
    await lockFile(tx, id);
    const row = await lockForChange(tx, userId, id);
    if (typeof row === 'string') return row;
    if (!row.deletedAt) return { txid: null, state: stateOf(row) };
    await requireQuota(tx, row.workspaceId, row.size);
    if (row.status === 'ready') {
      // While its volume is away, a file is not gone.
      await requireDirectory();
      if (!(await bringBack(id))) return 'gone';
    }
    await tx.update(attachments).set({ deletedAt: null }).where(eq(attachments.id, id));
    return { txid: await currentTxid(tx), state: row.status };
  });
}

/** Sets a file aside unless an attachment still has it, asked with its place held. */
export function setAsideUnused(id: string) {
  return db.transaction(async (tx) => {
    await lockFile(tx, id);
    const [used] = await tx
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(eq(attachments.id, id), isNull(attachments.deletedAt)));
    if (!used) await setAside(id);
  });
}

/** Of these ids, the ones no attachment has any more. */
export async function unusedIds(ids: readonly string[]) {
  const unused: string[] = [];
  const BATCH = 500;
  for (let start = 0; start < ids.length; start += BATCH) {
    const batch = ids.slice(start, start + BATCH);
    // A server job across every workspace, so it does not filter by membership.
    const used = new Set(
      (
        await db
          .select({ id: attachments.id })
          .from(attachments)
          .where(and(inArray(attachments.id, batch), isNull(attachments.deletedAt)))
      ).map((row) => row.id),
    );
    unused.push(...batch.filter((id) => !used.has(id)));
  }
  return unused;
}

/**
 * Forgets files announced long ago whose bytes never came, as when a device was wiped before
 * it could upload. They leave no tombstone, so a device that does come back can start over.
 */
export function deleteAbandoned(olderThanDays: number) {
  // In a transaction so that `db/walNudge.ts` checks that it reaches Electric.
  return db.transaction((tx) =>
    tx
      .delete(attachments)
      .where(
        and(
          eq(attachments.status, 'pending'),
          isNull(attachments.deletedAt),
          lt(attachments.createdAt, sql`now() - make_interval(days => ${olderThanDays})`),
        ),
      ),
  );
}

/** A file the user can read now, for its content. */
export async function readableAttachments(userId: string, ids: readonly string[]) {
  return db
    .select()
    .from(attachments)
    .where(
      and(
        inArray(attachments.id, [...ids]),
        eq(attachments.status, 'ready'),
        isNull(attachments.deletedAt),
        inArray(attachments.workspaceId, memberWorkspaces(db, userId)),
      ),
    );
}

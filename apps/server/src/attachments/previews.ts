import { access, rename, rm } from 'node:fs/promises';
import type { AttachmentKind } from '@throw/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db/client';
import { attachments } from '../db/schema';
import { inspectMedia } from './media';
import { originalPath, partPath, previewPath } from './storage';
import { lockFile } from './writes';

const remaking = new Map<string, Promise<boolean>>();
/**
 * When a preview last could not be made, so that asking for one repeatedly costs little. Tried
 * again later: a full disk or a busy server also ends an attempt.
 */
const failedAt = new Map<string, number>();
const RETRY_MS = 10 * 60 * 1000;

/**
 * Makes a preview again that should be there: backups leave them out. Requests for the same
 * one share the work.
 */
export function remakePreview(id: string, kind: AttachmentKind): Promise<boolean> {
  if (Date.now() - (failedAt.get(id) ?? 0) < RETRY_MS) return Promise.resolve(false);
  const running = remaking.get(id);
  if (running) return running;
  const work = remake(id, kind).finally(() => remaking.delete(id));
  remaking.set(id, work);
  return work;
}

async function remake(id: string, kind: AttachmentKind) {
  const isHere = () =>
    access(originalPath(id)).then(
      () => true,
      () => false,
    );
  // A lost original may yet be restored, and is not held against it.
  if (!(await isHere())) return false;
  const part = partPath(id);
  try {
    const { hasPreview } = await inspectMedia(originalPath(id), kind, part);
    if (!hasPreview) {
      if (await isHere()) failedAt.set(id, Date.now());
      return false;
    }
    failedAt.delete(id);
    return await db.transaction(async (tx) => {
      await lockFile(tx, id);
      // It may have been removed meanwhile. Who may read it was checked by the request.
      const [used] = await tx
        .select({ id: attachments.id })
        .from(attachments)
        .where(and(eq(attachments.id, id), isNull(attachments.deletedAt)));
      if (used) await rename(part, previewPath(id));
      return used !== undefined;
    });
  } finally {
    await rm(part, { force: true });
  }
}

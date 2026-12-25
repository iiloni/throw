import { zValidator } from '@hono/zod-validator';
import {
  type AttachmentAccess,
  type AttachmentLimits,
  type AttachmentRefusal,
  type AttachmentWrite,
  attachmentAccessRequestSchema,
  createAttachmentSchema,
  updateAttachmentSchema,
} from '@throw/shared';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { ATTACHMENT_ACCESS_MS, attachmentLink, readAttachmentAccess } from '../attachments/access';
import { remakePreview } from '../attachments/media';
import { fileResponse } from '../attachments/response';
import { AttachmentError, originalPath, previewPath, storageProblem } from '../attachments/storage';
import {
  attachmentQuotaBytes,
  createAttachment,
  findUpload,
  maxAttachmentBytes,
  readableAttachments,
  removeAttachment,
  renameAttachment,
  restoreAttachment,
  uploadAttachment,
  usedBytes,
} from '../attachments/writes';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { env } from '../env';
import { discardBody } from '../lib/bodyLimit';
import { requireUser } from '../lib/requireUser';
import { isMember } from '../lib/workspaces';

// Postgres prints ids in lower case, which files are named by.
const idParam = zValidator(
  'param',
  z.object({ id: z.uuid().transform((value) => value.toLowerCase()) }),
);

const REFUSAL_STATUS = {
  TOO_LARGE: 413,
  QUOTA_FULL: 413,
  TYPE_REFUSED: 415,
  SIZE_MISMATCH: 400,
  NO_STORAGE: 503,
  NO_SPACE: 507,
} as const satisfies Record<AttachmentRefusal, number>;

function onError(error: Error, c: Context<AppEnv>) {
  if (error instanceof AttachmentError)
    return c.json({ error: error.message, code: error.code }, REFUSAL_STATUS[error.code]);
  // A device that went away mid-upload, and reads no answer.
  if (c.req.raw.signal.aborted) return c.json({ error: 'The upload was interrupted' }, 400);
  console.error(error);
  return c.json({ error: 'Internal Server Error' }, 500);
}

/**
 * Reads on for an upload the server does not need, from the one who may send it. Without the
 * whole of it read, a device would see a broken connection and send it all again.
 */
const discardUpload = (body: Parameters<typeof discardBody>[0]) =>
  discardBody(body, { bytes: maxAttachmentBytes(), ms: 10 * 60 * 1000 });

/**
 * Files themselves, for `<img>` and `<video>` tags and agents' downloads, which send no session
 * or protocol header. A ticket stands in for both (ADR 0025), so this is mounted ahead of those
 * checks and looks up the ticket's user in the workspace on every request.
 */
export const attachmentContentRoutes = new Hono<AppEnv>()
  .onError(onError)
  .get('/:id/content', idParam, async (c) => {
    const { id } = c.req.valid('param');
    const userId = readAttachmentAccess(c.req.query('access') ?? '', id);
    c.header('Cache-Control', 'no-store');
    if (!userId) return c.json({ error: 'This link has expired' }, 401);
    const [row] = await readableAttachments(userId, [id]);
    if (!row) return c.json({ error: 'Not found' }, 404);
    const preview = c.req.query('preview') === 'true';
    if (preview && !row.hasPreview) return c.json({ error: 'Not found' }, 404);
    const answer = () =>
      fileResponse(preview ? previewPath(id) : originalPath(id), row, {
        method: c.req.method,
        preview,
        download: c.req.query('download') === 'true',
        range: c.req.header('range'),
        ifRange: c.req.header('if-range'),
      });
    const response =
      (await answer()) ?? (preview && (await remakePreview(id, row.kind)) ? await answer() : null);
    return response ?? c.json({ error: 'Not found' }, 404);
  });

/**
 * Files on tasks and comments. Every write is safe to replay: a create or an upload the server
 * already has answers `txid: null` with where the file stands now, and so does a removal.
 */
export const attachmentRoutes = new Hono<AppEnv>()
  .onError(onError)
  .use(requireUser)
  .get('/limits', zValidator('query', z.object({ workspaceId: z.uuid() })), async (c) => {
    const { workspaceId } = c.req.valid('query');
    if (!(await isMember(db, c.get('user')!.id, workspaceId)))
      return c.json({ error: 'Workspace not found' }, 404);
    c.header('Cache-Control', 'no-store');
    return c.json({
      available: (await storageProblem()) === null,
      maxBytes: maxAttachmentBytes(),
      types: env.ATTACHMENT_TYPES,
      quotaBytes: attachmentQuotaBytes(),
      usedBytes: await usedBytes(db, workspaceId),
    } satisfies AttachmentLimits);
  })
  .post('/access', zValidator('json', attachmentAccessRequestSchema), async (c) => {
    const userId = c.get('user')!.id;
    const now = Date.now();
    const rows = await readableAttachments(userId, c.req.valid('json').ids);
    c.header('Cache-Control', 'no-store');
    return c.json({
      links: rows.map(({ id }) => ({ id, path: attachmentLink(userId, id, now) })),
      expiresAt: new Date(now + ATTACHMENT_ACCESS_MS).toISOString(),
    } satisfies AttachmentAccess);
  })
  .post('/', zValidator('json', createAttachmentSchema), async (c) => {
    const result = await createAttachment(c.get('user')!.id, c.req.valid('json'));
    // Also a task or comment that went while the file waited on a device: it is dropped.
    if (result === 'no-task') return c.json({ error: 'Task not found' }, 404);
    if (result === 'no-comment') return c.json({ error: 'Comment not found' }, 404);
    if (result === 'not-author')
      return c.json({ error: 'Only the author can add files to a comment' }, 403);
    if (result === 'taken') return c.json({ error: 'Attachment id is in use' }, 409);
    return c.json(result satisfies AttachmentWrite, result.txid === null ? 200 : 201);
  })
  .put('/:id/content', idParam, async (c) => {
    const userId = c.get('user')!.id;
    const { body } = c.req.raw;
    const found = await findUpload(userId, c.req.valid('param').id);
    // Every answer waits for the rest of the body, within limits, or the client would see a
    // broken connection instead (see `bodyLimit`).
    if (found === 'not-found' || found === 'not-uploader') {
      await discardBody(body);
      return found === 'not-found'
        ? c.json({ error: 'Not found' }, 404)
        : c.json({ error: 'Only the one who attached it can upload it' }, 403);
    }
    if (found.state !== 'pending') {
      await discardUpload(body);
      return c.json({ txid: null, state: found.state } satisfies AttachmentWrite);
    }
    if (!body) return c.json({ error: 'Missing file' }, 400);
    const length = c.req.header('content-length');
    if (length !== undefined && Number(length) !== found.size) {
      await discardUpload(body);
      throw new AttachmentError('SIZE_MISMATCH', 'The file is not the size that was announced.');
    }
    const result = await uploadAttachment(found, userId, body).catch(async (error: unknown) => {
      // Refused before it was read, as when there is nowhere to keep it.
      if (!body.locked) await discardUpload(body);
      throw error;
    });
    if (result === 'not-found') return c.json({ error: 'Not found' }, 404);
    return c.json(result satisfies AttachmentWrite);
  })
  .patch('/:id', idParam, zValidator('json', updateAttachmentSchema), async (c) => {
    const { id } = c.req.valid('param');
    const result = await renameAttachment(c.get('user')!.id, id, c.req.valid('json').name);
    if (result === 'not-found') return c.json({ error: 'Not found' }, 404);
    if (result === 'not-author')
      return c.json({ error: 'Only the author can change a comment’s files' }, 403);
    return c.json({ txid: result });
  })
  .delete('/:id', idParam, async (c) => {
    const { id } = c.req.valid('param');
    const result = await removeAttachment(c.get('user')!.id, id);
    if (result === 'not-author')
      return c.json({ error: 'Only the author can change a comment’s files' }, 403);
    // Already gone, perhaps with its task.
    return c.json({ txid: result === 'not-found' ? null : result });
  })
  .post('/:id/restore', idParam, async (c) => {
    const { id } = c.req.valid('param');
    const result = await restoreAttachment(c.get('user')!.id, id);
    if (result === 'not-found') return c.json({ error: 'Not found' }, 404);
    if (result === 'not-author')
      return c.json({ error: 'Only the author can change a comment’s files' }, 403);
    if (result === 'gone') return c.json({ error: 'The file has been deleted' }, 410);
    return c.json(result satisfies AttachmentWrite);
  });

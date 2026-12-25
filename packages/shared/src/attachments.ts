import { z } from 'zod';
import { timestampSchema } from './sync';

/**
 * Files on tasks and comments (ADR 0025). A row says what a file is and syncs like any other;
 * its bytes are uploaded and read separately, never through Electric or the outbox's JSON.
 */

/** How the app shows a file. `file` is anything a browser should only download. */
export const attachmentKindSchema = z.enum(['image', 'video', 'audio', 'file']);
export type AttachmentKind = z.infer<typeof attachmentKindSchema>;

/** `pending` until the server has every byte of the file. */
export const attachmentStatusSchema = z.enum(['pending', 'ready']);
export type AttachmentStatus = z.infer<typeof attachmentStatusSchema>;

// The types a browser draws or plays without running anything in them. SVG and HTML are left
// out, as they can hold scripts: they are plain files, only ever downloaded.
const INLINE_TYPES: Record<Exclude<AttachmentKind, 'file'>, readonly string[]> = {
  image: [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/webp',
    'image/avif',
    'image/heic',
    'image/heif',
    'image/bmp',
  ],
  video: [
    'video/mp4',
    'video/webm',
    'video/quicktime',
    'video/x-m4v',
    'video/x-matroska',
    'video/matroska',
    'video/ogg',
    'video/mpeg',
    'video/mp2t',
    'video/3gpp',
    'video/3gpp2',
    'video/x-msvideo',
    'video/x-flv',
  ],
  audio: [
    'audio/mpeg',
    'audio/mp4',
    'audio/x-m4a',
    'audio/aac',
    'audio/ogg',
    'audio/opus',
    'audio/webm',
    'audio/wav',
    'audio/x-wav',
    'audio/wave',
    'audio/flac',
    'audio/x-flac',
    'audio/3gpp',
    'audio/amr',
  ],
};

/** The kind of a file by its media type, which is all a device or the server goes by. */
export function attachmentKind(mimeType: string): AttachmentKind {
  const type = mimeType.toLowerCase();
  if (INLINE_TYPES.image.includes(type)) return 'image';
  if (INLINE_TYPES.video.includes(type)) return 'video';
  if (INLINE_TYPES.audio.includes(type)) return 'audio';
  return 'file';
}

/** Whether a media type matches one of the patterns: `image/png`, `image/*` or `*` + `/*`. */
export function attachmentTypeAllowed(mimeType: string, patterns: readonly string[]) {
  const type = mimeType.toLowerCase();
  return patterns.some((pattern) =>
    pattern === '*/*'
      ? true
      : pattern.endsWith('/*')
        ? type.startsWith(pattern.slice(0, -1))
        : type === pattern,
  );
}

const MIME_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

/** A media type without its parameters, as `video/webm;codecs=vp9` arrives from a recorder. */
export const attachmentMimeTypeSchema = z
  .string()
  .transform((value) => (value.split(';')[0] ?? '').trim().toLowerCase())
  .pipe(z.string().max(127).regex(MIME_TYPE, 'Not a media type'));

export const MAX_ATTACHMENT_NAME_LENGTH = 255;

/** A file's name as shown and downloaded. It never names anything on the server's disk. */
export const attachmentNameSchema = z
  .string()
  // Control characters, halves of surrogate pairs (which cannot be encoded) and slashes.
  .transform((value) => value.replace(/[\p{Cc}\p{Cs}/\\]/gu, '_').trim())
  .pipe(z.string().min(1).max(MAX_ATTACHMENT_NAME_LENGTH));

const idSchema = z.uuid().transform((value) => value.toLowerCase());

/** Postgres's largest `integer`, which holds the size. Each server sets a lower limit. */
export const MAX_ATTACHMENT_SIZE = 2_147_483_647;

/** An attachment as devices sync it. Removed ones are left out of the shape. */
export const attachmentSchema = z.object({
  /** UUIDv7 made by the device, so a file can be attached offline. */
  id: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  taskId: z.uuid(),
  /** The comment it belongs to, or null for one on the task itself. */
  commentId: z.uuid().nullable(),
  /** Who attached it, or null once their account is gone. */
  userId: z.string().nullable(),
  name: z.string(),
  mimeType: z.string(),
  kind: attachmentKindSchema,
  /** In bytes. */
  size: z.number().int(),
  status: attachmentStatusSchema,
  /** As displayed, after rotation. Null until uploaded, or when the server could not read it. */
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
  durationMs: z.number().int().nullable(),
  /** Average frames per second of a video. */
  frameRate: z.number().nullable(),
  /** Whether the server has a WebP preview of it: a small image, or a video's first frame. */
  hasPreview: z.boolean(),
  createdAt: timestampSchema,
});
export type Attachment = z.infer<typeof attachmentSchema>;

/** Announces a file before its bytes. The server sets everything else from the task. */
export const createAttachmentSchema = z.strictObject({
  id: idSchema,
  taskId: idSchema,
  commentId: idSchema.nullable().default(null),
  name: attachmentNameSchema,
  mimeType: attachmentMimeTypeSchema,
  size: z.number().int().min(1).max(MAX_ATTACHMENT_SIZE),
});
export type CreateAttachment = z.output<typeof createAttachmentSchema>;

export const updateAttachmentSchema = z.strictObject({ name: attachmentNameSchema });
export type UpdateAttachment = z.output<typeof updateAttachmentSchema>;

/**
 * Where an attachment stands after a write. `removed` tells a device that replays a create or
 * an upload that the file was removed since, so it can drop its copy.
 */
export const attachmentStateSchema = z.enum(['pending', 'ready', 'removed']);
export type AttachmentState = z.infer<typeof attachmentStateSchema>;

export const attachmentWriteSchema = z.object({
  txid: z.number().nullable(),
  state: attachmentStateSchema,
});
export type AttachmentWrite = z.infer<typeof attachmentWriteSchema>;

/** Why the server refused a file, beside the message. */
export const attachmentRefusalSchema = z.enum([
  /** Over the server's limit for one file. */
  'TOO_LARGE',
  /** The workspace's files are at its quota. */
  'QUOTA_FULL',
  /** A media type this server does not take. */
  'TYPE_REFUSED',
  /** What arrived is not the announced number of bytes. */
  'SIZE_MISMATCH',
  /** The server has nowhere lasting to keep files until its operator mounts a volume. */
  'NO_STORAGE',
  /** The server's disk is nearly full. */
  'NO_SPACE',
]);
export type AttachmentRefusal = z.infer<typeof attachmentRefusalSchema>;

/** Asks for links to read files with: `<img>` and `<video>` cannot send a session. */
export const attachmentAccessRequestSchema = z.strictObject({
  ids: z.array(idSchema).min(1).max(100),
});
export const attachmentAccessSchema = z.object({
  /** One for each file the user can read now. Others are left out. */
  links: z.array(
    z.object({
      id: z.uuid(),
      /** A path on the server. Add `&preview=true` or `&download=true`. */
      path: z.string(),
    }),
  ),
  expiresAt: timestampSchema,
});
export type AttachmentAccess = z.infer<typeof attachmentAccessSchema>;

/** What a workspace can attach now, for a device to check before it takes a file. */
export const attachmentLimitsSchema = z.object({
  /** False while the server has nowhere lasting to keep files. */
  available: z.boolean(),
  maxBytes: z.number().int(),
  /** Media type patterns for `attachmentTypeAllowed`. */
  types: z.array(z.string()),
  /** Null without a quota. */
  quotaBytes: z.number().int().nullable(),
  usedBytes: z.number().int(),
});
export type AttachmentLimits = z.infer<typeof attachmentLimitsSchema>;

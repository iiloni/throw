import { z } from 'zod';
import { timestampSchema } from './sync';

/**
 * How far one person has read a task's comments, on all their devices (THR-240,
 * docs/data-model.md "Comment read"). `readAt` is the newest comment's server time they have
 * had on screen, so it only ever moves forward. Private to the reader: no history, change
 * feed or webhooks.
 */
export const commentReadSchema = z.object({
  taskId: z.uuid(),
  /** The reader, set by the server. */
  userId: z.string(),
  workspaceId: z.uuid(),
  readAt: timestampSchema,
});
export type CommentRead = z.infer<typeof commentReadSchema>;

/** A device's local record holds at most this many tasks, so one request carries all of it. */
export const MAX_COMMENT_READS = 2000;

/**
 * Tasks read up to a time. Replays and out-of-order writes are safe: each task keeps the later
 * of what it has and what is sent, and a task the reader cannot reach is skipped.
 */
export const markCommentReadsSchema = z.strictObject({
  reads: z
    .array(z.strictObject({ taskId: z.uuid(), readAt: timestampSchema }))
    .min(1)
    .max(MAX_COMMENT_READS),
});
export type MarkCommentReads = z.output<typeof markCommentReadsSchema>;

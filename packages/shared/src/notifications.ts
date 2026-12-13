import { z } from 'zod';
import { markCommentReadsSchema } from './commentReads';
import { statusCategorySchema } from './statuses';
import { timestampSchema, txidResponseSchema } from './sync';

export const notificationKindSchema = z.enum(['mention', 'reply', 'comment', 'status', 'created']);
export type NotificationKind = z.infer<typeof notificationKindSchema>;

export const notificationActorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user'), id: z.string(), name: z.string() }),
  z.object({ kind: z.literal('agent'), agentId: z.uuid(), name: z.string() }),
  z.object({ kind: z.literal('github') }),
]);
export type NotificationActor = z.infer<typeof notificationActorSchema>;

export const notificationSummarySchema = z.object({
  taskKey: z.string(),
  title: z.string(),
  commentId: z.uuid().optional(),
  status: z.object({ id: z.uuid(), name: z.string(), category: statusCategorySchema }).optional(),
});
export type NotificationSummary = z.infer<typeof notificationSummarySchema>;

export const taskNotificationSchema = z.object({
  userId: z.string(),
  taskId: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  lastEventAt: timestampSchema,
  readAt: timestampSchema.nullable(),
  eventCount: z.number().int().positive(),
  kinds: z.array(notificationKindSchema).nonempty(),
  hasMention: z.boolean(),
  latestKind: notificationKindSchema,
  latestActor: notificationActorSchema,
  latestSummary: notificationSummarySchema,
});
export type TaskNotification = z.infer<typeof taskNotificationSchema>;

export const notificationSettingsSchema = z.object({
  mentionsAndReplies: z.boolean(),
  comments: z.boolean(),
  statusChanges: z.boolean(),
  newTasks: z.boolean(),
  pushMode: z.enum(['off', 'mentions', 'all']),
  markCommentsReadOnNotificationRead: z.boolean(),
});
export type NotificationSettings = z.infer<typeof notificationSettingsSchema>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  mentionsAndReplies: true,
  comments: true,
  statusChanges: true,
  newTasks: false,
  pushMode: 'off',
  markCommentsReadOnNotificationRead: false,
};

export const updateNotificationSettingsSchema = notificationSettingsSchema.partial().strict();
export type UpdateNotificationSettings = z.infer<typeof updateNotificationSettingsSchema>;
export const notificationSettingsResponseSchema = notificationSettingsSchema.extend({
  mutedProjectIds: z.array(z.uuid()),
});
export type NotificationSettingsResponse = z.infer<typeof notificationSettingsResponseSchema>;

export const notificationMutedProjectSchema = z.object({
  userId: z.string(),
  workspaceId: z.uuid(),
  projectId: z.uuid(),
  createdAt: timestampSchema,
});
export type NotificationMutedProject = z.infer<typeof notificationMutedProjectSchema>;

export const markNotificationsReadSchema = z.union([
  markCommentReadsSchema.shape.reads,
  z.strictObject({
    workspaceId: z.uuid(),
    projectId: z.uuid().optional(),
    before: timestampSchema,
  }),
]);
export type MarkNotificationsRead = z.infer<typeof markNotificationsReadSchema>;
export const markNotificationsReadResponseSchema = txidResponseSchema;
export type MarkNotificationsReadResponse = z.infer<typeof markNotificationsReadResponseSchema>;

/** Whether an event's kinds for a reader ring on their browsers under their push mode. */
export function pushesActivity(
  mode: NotificationSettings['pushMode'],
  kinds: readonly NotificationKind[],
) {
  if (mode === 'all') return kinds.length > 0;
  if (mode === 'mentions') return kinds.includes('mention') || kinds.includes('reply');
  return false;
}

/** The tag an activity push for one reader's task shows under, replacing the last one. */
export const activityPushTag = (userId: string, taskId: string | null) =>
  `throw-activity:${userId}:${taskId ?? 'more'}`;

const TITLE_LIMIT = 200;
const NAME_LIMIT = 80;

const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit - 1)}…` : text;

/**
 * What an activity push says: the task, then who did what to it. Every part is capped, so a
 * push stays well inside what a push service and Postgres's `NOTIFY` carry.
 */
export function activityPushText(
  kind: NotificationKind,
  actor: NotificationActor,
  summary: NotificationSummary,
) {
  const name =
    actor.kind === 'github' ? 'GitHub' : clip(actor.name.trim(), NAME_LIMIT) || 'Someone';
  const task = clip(summary.title, TITLE_LIMIT);
  const status = summary.status ? clip(summary.status.name, NAME_LIMIT) : null;
  const body = {
    mention: `${name} mentioned you`,
    reply: `${name} replied to you`,
    comment: `${name} commented`,
    status: status ? `${name} moved it to ${status}` : `${name} moved it`,
    created: `${name} created it`,
  }[kind];
  return { title: task ? `${summary.taskKey} · ${task}` : summary.taskKey, body };
}

/**
 * An activity push (THR-268): one reader's notification for a task, or, when a burst of changes
 * reaches more tasks than are worth a notification each, one that stands for the rest
 * (`taskId` null). Shown under `tag`, so a newer one for the same task replaces it.
 */
export const activityPushSchema = z.object({
  type: z.literal('activity'),
  taskId: z.uuid().nullable(),
  title: z.string(),
  body: z.string(),
  userId: z.string().optional(),
  workspaceId: z.uuid(),
  projectId: z.uuid().nullable(),
  taskKey: z.string().nullable(),
  notificationKind: notificationKindSchema.nullable(),
  commentId: z.uuid().optional(),
  tag: z.string(),
});
export type ActivityPush = z.infer<typeof activityPushSchema>;

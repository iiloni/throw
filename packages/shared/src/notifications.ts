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

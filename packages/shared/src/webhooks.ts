import { z } from 'zod';
import { commentMentionSchema } from './mentions';
import { statusCategorySchema } from './statuses';
import { timestampSchema } from './sync';

/** Outbound webhooks: a thin signal that a workspace changed (ADR 0015). */

export const WEBHOOK_EVENTS = [
  'task.created',
  'task.updated',
  'task.deleted',
  'comment.created',
  'comment.updated',
  'comment.deleted',
  'structure.updated',
  'webhook.test',
] as const;

export const webhookEventSchema = z.enum(WEBHOOK_EVENTS);
export type WebhookEvent = z.infer<typeof webhookEventSchema>;

export const WEBHOOK_HEADERS = {
  event: 'X-Throw-Event',
  delivery: 'X-Throw-Delivery',
  signature: 'X-Throw-Signature',
} as const;

export const WEBHOOK_USER_AGENT = 'Throw-Webhooks/1';
export const WEBHOOK_SECRET_PREFIX = 'throw_whsec_';
export const MAX_WEBHOOK_URL_LENGTH = 2048;

/**
 * A webhook may wait until changes pause before it sends (ADR 0015). The wait is the
 * webhook's: any change it follows, to any task, comment or project's structure, restarts it
 * for everything waiting. A window of 0 sends every change at once; `webhook.test` is sent at
 * once whatever the window.
 */
export const MAX_WEBHOOK_QUIET_WINDOW_SECONDS = 600;
export const WEBHOOK_QUIET_WINDOW_PRESETS = [0, 30, 60, 120, 300, 600] as const;

export const webhookQuietWindowSchema = z
  .number()
  .int()
  .min(0)
  .max(MAX_WEBHOOK_QUIET_WINDOW_SECONDS);

const webhookNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);

/** Syntax only. The server applies its delivery policy, including DNS, separately. */
export const webhookUrlSchema = z
  .string()
  .trim()
  .max(MAX_WEBHOOK_URL_LENGTH)
  .pipe(z.url({ protocol: /^https?$/ }));

/**
 * What a webhook linked to an agent (`mentionAgentId`) wakes it for (THR-252). `mentions`: only
 * comments that newly mention the agent or reply to its comments, in the webhook's project or,
 * without one, every project the agent reaches. `project_and_mentions`: every change in the
 * webhook's project, and the agent's mentions and replies in any project it reaches, as one
 * webhook with one delivery per change. Either way the agent's pause and project scope apply,
 * and its own writes never wake it.
 */
export const WEBHOOK_AGENT_TRIGGERS = ['mentions', 'project_and_mentions'] as const;
export const webhookAgentTriggerSchema = z.enum(WEBHOOK_AGENT_TRIGGERS);
export type WebhookAgentTrigger = z.infer<typeof webhookAgentTriggerSchema>;

const triggerNeeds = {
  message: 'Every change in a project and an agent’s mentions needs both an agent and a project',
  path: ['agentTrigger'],
};

export const createWebhookSchema = z
  .strictObject({
    workspaceId: z.uuid(),
    /** Limits events to one project in the workspace. Null follows the whole workspace. */
    projectId: z.uuid().nullable().default(null),
    name: webhookNameSchema,
    url: webhookUrlSchema,
    /** Skips writes made through MCP tokens, so an agent is not woken by its own changes. */
    ignoreTokenWrites: z.boolean().default(true),
    /**
     * Seconds without changes before a delivery is sent. Left out means 0, so a client only
     * sends it to a server that lists `quietWindow` support and older servers keep accepting
     * the body.
     */
    quietWindowSeconds: webhookQuietWindowSchema.optional(),
    /**
     * Follows only comments that `@mention` this agent of the user's in the workspace (THR-216).
     * Left out or null follows every change in scope. Sent only to a server that lists
     * `mentionTargets`, as older servers refuse the field.
     */
    mentionAgentId: z.uuid().nullable().optional(),
    /**
     * What the agent is woken for (THR-252). Left out means `mentions`. Sent only to a server that
     * lists `agentTriggers`, as older servers refuse the field.
     */
    agentTrigger: webhookAgentTriggerSchema.optional(),
  })
  .refine(
    (body) =>
      body.agentTrigger !== 'project_and_mentions' ||
      (Boolean(body.mentionAgentId) && body.projectId !== null),
    triggerNeeds,
  );

export const updateWebhookSchema = z
  .strictObject({
    name: webhookNameSchema,
    url: webhookUrlSchema,
    projectId: z.uuid().nullable(),
    ignoreTokenWrites: z.boolean(),
    enabled: z.boolean(),
    quietWindowSeconds: webhookQuietWindowSchema,
    mentionAgentId: z.uuid().nullable(),
    /**
     * Checked against the agent and project the webhook has after the change. Left out, a
     * change that leaves it without an agent or a project goes back to `mentions`.
     */
    agentTrigger: webhookAgentTriggerSchema,
  })
  .partial()
  .refine((body) => Object.keys(body).length > 0, 'Change at least one field');

export const webhookDeliveryStatusSchema = z.enum(['ok', 'error']);

export const webhookSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  projectId: z.uuid().nullable(),
  name: z.string(),
  url: z.string(),
  ignoreTokenWrites: z.boolean(),
  enabled: z.boolean(),
  /** Absent from servers before quiet windows, which send at once. */
  quietWindowSeconds: z.number().int().min(0).default(0),
  /** The agent whose `@mentions` it follows, or null for every change. Absent from older servers. */
  mentionAgentId: z.uuid().nullable().default(null),
  /** What the linked agent is woken for. Absent from servers before THR-252: `mentions`. */
  agentTrigger: webhookAgentTriggerSchema.default('mentions'),
  createdAt: timestampSchema,
  lastDeliveryAt: timestampSchema.nullable(),
  lastDeliveryStatus: webhookDeliveryStatusSchema.nullable(),
  /** The receiver's HTTP status, when it answered. */
  lastResponseStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
});

export const webhooksResponseSchema = z.object({
  webhooks: z.array(webhookSchema),
  /** The server accepts `quietWindowSeconds`. Older servers leave it out and refuse the field. */
  quietWindow: z.boolean().default(false),
  /** The server accepts `mentionAgentId` (THR-216). Older servers leave it out and refuse it. */
  mentionTargets: z.boolean().default(false),
  /**
   * The server accepts `agentTrigger`, checks a linked agent's project scope and lists each
   * agent's pause and projects (THR-252). Older servers leave it out and refuse the field.
   */
  agentTriggers: z.boolean().default(false),
  workspaces: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      projects: z.array(z.object({ id: z.uuid(), name: z.string(), key: z.string() })),
      /**
       * The user's own agents there, which a webhook can link to. A webhook follows only what
       * its agent may read: nothing while it is `paused`, and only its `projectIds` (null for
       * every project). Both absent from servers before THR-252.
       */
      agents: z
        .array(
          z.object({
            id: z.uuid(),
            name: z.string(),
            paused: z.boolean().default(false),
            projectIds: z.array(z.uuid()).nullable().default(null),
          }),
        )
        .default([]),
    }),
  ),
});

export const webhookResponseSchema = z.object({ webhook: webhookSchema });

/** The signing secret is returned once, when it is made. */
export const webhookSecretResponseSchema = z.object({
  secret: z.string(),
  webhook: webhookSchema,
});

export const webhookTestResponseSchema = z.object({
  deliveryId: z.uuid(),
  ok: z.boolean(),
  responseStatus: z.number().int().nullable(),
  error: z.string().nullable(),
  webhook: webhookSchema,
});

/**
 * Quiet mode (ADR 0015): a user pauses their webhooks in a workspace while making a batch of
 * changes. Changes fold to their net effect and nothing is sent meanwhile, apart from
 * Settings' `webhook.test`, which is always sent at once; turning it off sends what has a net
 * change at once. An older server answers 404 and the app offers no toggle.
 */
export const webhookQuietModeQuerySchema = z.object({ workspaceId: z.uuid() });

export const setWebhookQuietModeSchema = z.strictObject({
  workspaceId: z.uuid(),
  quiet: z.boolean(),
});

export const webhookQuietModeSchema = z.object({
  workspaceId: z.uuid(),
  quiet: z.boolean(),
  /** When quiet mode was turned on. */
  since: timestampSchema.nullable(),
  /** The user's webhooks in the workspace that are turned on. */
  enabledWebhooks: z.number().int().min(0),
});

/**
 * The delivered body. It names what changed and leaves the content to MCP `list_changes`,
 * which a receiver calls with its saved cursor.
 */
export const webhookPayloadSchema = z.object({
  deliveryId: z.uuid(),
  event: webhookEventSchema,
  workspaceId: z.uuid(),
  projectId: z.uuid().nullable(),
  projectKey: z.string().nullable(),
  entityType: z.enum(['task', 'comment', 'project', 'status', 'tag', 'webhook']),
  kind: z.string(),
  taskId: z.uuid().optional(),
  taskKey: z.string().nullable().optional(),
  actor: z.object({
    kind: z.enum(['user', 'token']),
    integration: z.literal('github').optional(),
    viaTokenName: z.string().nullable().optional(),
  }),
  changedFields: z.array(z.string()).optional(),
  statusTo: z
    .object({ id: z.uuid(), name: z.string(), category: statusCategorySchema })
    .nullable()
    .optional(),
  /**
   * A comment event's comment: what it replies to, the agent who wrote that comment (THR-251)
   * and whom it mentions (not on deletes).
   */
  comment: z
    .object({
      id: z.uuid(),
      replyToId: z.uuid().nullable().optional(),
      replyToAgentId: z.uuid().nullable().optional(),
      mentions: z.array(commentMentionSchema).optional(),
    })
    .optional(),
  occurredAt: timestampSchema,
});

export type CreateWebhook = z.input<typeof createWebhookSchema>;
export type UpdateWebhook = z.infer<typeof updateWebhookSchema>;
export type Webhook = z.infer<typeof webhookSchema>;
export type WebhooksResponse = z.infer<typeof webhooksResponseSchema>;
export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;
export type WebhookTestResponse = z.infer<typeof webhookTestResponseSchema>;
export type WebhookQuietMode = z.infer<typeof webhookQuietModeSchema>;
export type SetWebhookQuietMode = z.infer<typeof setWebhookQuietModeSchema>;

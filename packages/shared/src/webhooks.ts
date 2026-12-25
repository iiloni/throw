import { z } from 'zod';
import { activityChangeSchema } from './activity';
import { agentChangeSchema, undoneChangeSchema } from './agentChanges';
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

export const webhookNameSchema = z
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

/**
 * The kinds of change a webhook can narrow itself to (THR-165). A task update counts as each
 * kind it contains: `moved` (its status or position), `github` (a GitHub pull request or issue
 * link added, removed or changing state), `edited` (anything else: fields, tags, task relations,
 * its parent, the trash). `created` and `deleted` (a purge) are tasks' other events, `comments`
 * every comment event and `structure` a project's, status's or tag's. Null follows them all.
 */
export const WEBHOOK_CHANGE_TYPES = [
  'created',
  'moved',
  'edited',
  'github',
  'deleted',
  'comments',
  'structure',
] as const;
export const webhookChangeTypeSchema = z.enum(WEBHOOK_CHANGE_TYPES);
export type WebhookChangeType = z.infer<typeof webhookChangeTypeSchema>;

export const webhookChangeTypesSchema = z
  .array(webhookChangeTypeSchema)
  .min(1)
  .max(WEBHOOK_CHANGE_TYPES.length)
  .refine((types) => new Set(types).size === types.length, 'List each kind of change once');

/** Who made a change, as a webhook's source filters tell them apart (THR-165). */
export const WEBHOOK_SOURCES = ['user', 'token', 'github'] as const;
export type WebhookSource = (typeof WEBHOOK_SOURCES)[number];

/**
 * Status filters apply only to moves into or out of a chosen status (THR-293).
 * Other changes, including task creation and comments, count in every status.
 */
export const MAX_WEBHOOK_STATUS_IDS = 100;
export const webhookStatusIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(MAX_WEBHOOK_STATUS_IDS)
  .refine((ids) => new Set(ids).size === ids.length, 'List each status once');

/** A webhook linked to an agent that wakes it only when it is mentioned or replied to. */
export const mentionsOnly = (target: {
  mentionAgentId?: string | null;
  agentTrigger?: WebhookAgentTrigger;
}) => Boolean(target.mentionAgentId) && target.agentTrigger !== 'project_and_mentions';

const filtersNeed = {
  message: 'Filters apply to every change in a project, not to an agent’s mentions alone',
  path: ['changeTypes'],
};
const statusesNeed = {
  message: 'Choose a project to filter by status',
  path: ['statusIds'],
};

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
    /**
     * The kinds of change it follows (THR-165); left out or null follows every kind. Sent, like
     * `statusIds` and `ignoreIntegrationWrites`, only to a server that lists `filters`.
     */
    changeTypes: webhookChangeTypesSchema.nullable().optional(),
    /** Moves into or out of these statuses count. Omitted or null follows every move. */
    statusIds: webhookStatusIdsSchema.nullable().optional(),
    /** Skips changes GitHub makes through the project's connection (ADR 0017). */
    ignoreIntegrationWrites: z.boolean().optional(),
  })
  .refine(
    (body) =>
      body.agentTrigger !== 'project_and_mentions' ||
      (Boolean(body.mentionAgentId) && body.projectId !== null),
    triggerNeeds,
  )
  .refine((body) => !body.statusIds || body.projectId !== null, statusesNeed)
  .refine((body) => !mentionsOnly(body) || (!body.changeTypes && !body.statusIds), filtersNeed);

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
    /**
     * Checked against the webhook's target after the change. Left out, a change that leaves it
     * following an agent's mentions alone clears both filters, and one that changes or clears
     * its project clears `statusIds`, which belonged to the old project.
     */
    changeTypes: webhookChangeTypesSchema.nullable(),
    statusIds: webhookStatusIdsSchema.nullable(),
    ignoreIntegrationWrites: z.boolean(),
    undoes: undoneChangeSchema,
  })
  .partial()
  .refine(
    (body) => Object.keys(body).some((field) => field !== 'undoes'),
    'Change at least one field',
  );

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
  /** The kinds of change it follows, or null for all. Absent from servers before THR-165. */
  changeTypes: z.array(webhookChangeTypeSchema).nullable().default(null),
  /**
   * The statuses it follows moves into or out of, or null for all. Only existing statuses
   * are listed. An empty list follows no status changes.
   */
  statusIds: z.array(z.uuid()).nullable().default(null),
  /** Skips GitHub's own changes. Absent from servers before THR-165, which send them. */
  ignoreIntegrationWrites: z.boolean().default(false),
  createdAt: timestampSchema,
  lastDeliveryAt: timestampSchema.nullable(),
  lastDeliveryStatus: webhookDeliveryStatusSchema.nullable(),
  /** The receiver's HTTP status, when it answered. */
  lastResponseStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  /** What agents changed about it over MCP, newest first. Absent from servers before THR-332. */
  agentChanges: z.array(agentChangeSchema).default([]),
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
  /**
   * The server accepts `changeTypes`, `statusIds` and `ignoreIntegrationWrites` and lists each
   * project's statuses (THR-165). Older servers leave it out and refuse the fields.
   */
  filters: z.boolean().default(false),
  workspaces: z.array(
    z.object({
      id: z.uuid(),
      name: z.string(),
      projects: z.array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          key: z.string(),
          /** In board order. Absent from servers before THR-165. */
          statuses: z
            .array(z.object({ id: z.uuid(), name: z.string(), category: statusCategorySchema }))
            .default([]),
        }),
      ),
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
 * What quiet mode has waiting to send (THR-253): the user's turned-on webhooks in a workspace
 * with their unsent `pending` deliveries, grouped by what they announce. `held` deliveries, which
 * have nothing to say, and `webhook.test` are left out. Each task's net changes are told as its
 * activity log tells them, with names resolved, but never a description's or comment's text,
 * nor a receiver's address. A webhook lists its `MAX_QUEUED_SUBJECTS` most recently changed
 * subjects and counts the rest. An older server answers 404.
 */
export const MAX_QUEUED_SUBJECTS = 5;
/** Changes told per task; the rest are counted. */
export const MAX_QUEUED_CHANGES = 6;

/**
 * One net change waiting for a task, as an activity log item says it (`ActivityChange`, always
 * applied). `valued` is false for a field changed without values to compare, such as a
 * description, or a GitHub link (`relationId`, no `relation`), which says only that it changed.
 */
export const webhookQueuedChangeSchema = activityChangeSchema
  .pick({
    field: true,
    tagId: true,
    relationId: true,
    relation: true,
    previous: true,
    requested: true,
    previousName: true,
    requestedName: true,
  })
  .extend({ valued: z.boolean() });

export const webhookQueuedSubjectSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('task'),
    taskId: z.uuid(),
    /** Null once the task's project is gone. */
    taskKey: z.string().nullable(),
    /** Its waiting deliveries, comments included. */
    deliveries: z.number().int().min(1),
    /** Comment notices among them, each its own delivery. */
    comments: z.number().int().min(0),
    /**
     * Deliveries among them that failed once and keep their own retry schedule. They are not
     * told in `changes`, which are what ending quiet mode sends at once.
     */
    retrying: z.number().int().min(0),
    /** The kinds of change folded into them, in `WEBHOOK_CHANGE_TYPES` order. */
    changeTypes: z.array(webhookChangeTypeSchema),
    /** Created while it waited: the status it was created in, if known. */
    created: z.object({ statusName: z.string().nullable() }).nullable(),
    deleted: z.boolean(),
    /** Its net changes after any creation, oldest field first. */
    changes: z.array(webhookQueuedChangeSchema),
    moreChanges: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('structure'),
    /** Null for the workspace's own structure. */
    projectId: z.uuid().nullable(),
    projectKey: z.string().nullable(),
    projectName: z.string().nullable(),
    deliveries: z.number().int().min(1),
  }),
]);

export const webhookQueuedWebhookSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  /** Every delivery it has waiting. */
  deliveries: z.number().int().min(0),
  /** Deliveries that failed once and keep their retry schedule after quiet mode ends. */
  retrying: z.number().int().min(0),
  subjects: z.array(webhookQueuedSubjectSchema),
  /** Subjects beyond those listed. */
  moreSubjects: z.number().int().min(0),
});

export const webhookQueuedSchema = z.object({
  workspaceId: z.uuid(),
  quiet: z.boolean(),
  /** Every waiting delivery across the webhooks. */
  deliveries: z.number().int().min(0),
  /** Only the webhooks with something waiting, the most recently changed first. */
  webhooks: z.array(webhookQueuedWebhookSchema),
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
export type WebhookQueued = z.infer<typeof webhookQueuedSchema>;
export type WebhookQueuedWebhook = z.infer<typeof webhookQueuedWebhookSchema>;
export type WebhookQueuedSubject = z.infer<typeof webhookQueuedSubjectSchema>;
export type WebhookQueuedChange = z.infer<typeof webhookQueuedChangeSchema>;

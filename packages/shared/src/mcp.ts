import { z } from 'zod';
import { activityChangeSchema } from './activity';
import {
  agentAccessSchema,
  agentIconSchema,
  agentNameSchema,
  agentSchema,
  agentSubtitleSchema,
} from './agents';
import { attachmentSchema } from './attachments';
import { colorSchema } from './colors';
import { reactionEmojiSchema } from './commentReactions';
import {
  githubReleaseSchema,
  githubReleasesResponseSchema,
  linkGithubRequestSchema,
  releaseBindingResponseSchema,
  taskGithubLinkSchema,
} from './github';
import { instructionsSchema } from './instructions';
import { commentMentionSchema } from './mentions';
import { positionSchema } from './position';
import { prioritySchema } from './priorities';
import { projectKeySchema, projectSchema, storedProjectKeySchema } from './projects';
import { sizeSchema } from './sizes';
import { statusCategorySchema, statusSchema } from './statuses';
import { timestampSchema } from './sync';
import { secondaryTagChangesSchema, tagSchema } from './tags';
import { taskRelationRoleSchema } from './taskRelations';
import { taskTitleSchema } from './tasks';
import {
  webhookAgentTriggerSchema,
  webhookChangeTypeSchema,
  webhookChangeTypesSchema,
  webhookDeliveryStatusSchema,
  webhookNameSchema,
  webhookQuietWindowSchema,
  webhookStatusIdsSchema,
} from './webhooks';

const uuid = z.uuid();
const taskRef = uuid.or(
  z
    .string()
    .max(64)
    .regex(/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/),
);
const operationId = z
  .uuidv7()
  .optional()
  .describe('Reuse this UUIDv7 only when retrying the same write.');
const markdown = z.string().max(48_000);
const pageInput = z.strictObject({
  cursor: uuid.optional().describe('The nextCursor returned by the previous page.'),
  limit: z.int().min(1).max(50).default(20),
});
export type McpPageInput = z.output<typeof pageInput>;

const timelineCursor = z.object({ id: uuid, createdAt: timestampSchema });
const timelinePageInput = z
  .strictObject({
    cursor: timelineCursor.optional(),
    limit: z.int().min(1).max(20).default(10),
  })
  .default({ limit: 10 });

// Plain strings: a tool's output schema is published as JSON Schema, which has no transforms.
const workspace = z.object({
  id: uuid,
  name: z.string(),
  instructions: z
    .string()
    .nullable()
    .describe('Workspace workflow instructions. Follow them in every project.'),
});
const project = projectSchema
  .pick({ id: true, name: true, color: true, icon: true, position: true, priorityNames: true })
  .extend({
    key: storedProjectKeySchema,
    trashed: z.boolean(),
    instructions: z
      .string()
      .nullable()
      .describe('Workflow instructions for this project, in addition to the workspace’s.'),
  });
const taskReference = z.object({ id: uuid, key: z.string() });
const task = taskReference.extend({
  projectId: uuid,
  title: taskTitleSchema,
  statusId: uuid,
  category: statusCategorySchema,
  priority: prioritySchema,
  size: sizeSchema.nullable(),
  parentId: uuid.nullable(),
  primaryTagId: uuid.nullable(),
  trashed: z.boolean(),
  effectivelyTrashed: z.boolean(),
  closedAt: timestampSchema.nullable(),
});
const relatedTask = taskReference.extend({
  projectId: uuid,
  title: taskTitleSchema,
  category: statusCategorySchema,
  effectivelyTrashed: z.boolean(),
});
const relation = z.object({
  id: uuid,
  relation: taskRelationRoleSchema.describe('How the task you asked about sees the other task.'),
  task: relatedTask,
});
const relationRole = taskRelationRoleSchema.describe(
  'blocks: this task blocks the other. blocked_by: the other blocks this one. duplicates: this task is a duplicate of the other. duplicated_by: the other is a duplicate of this one. relates_to: a plain link.',
);
const textDocument = z.object({ markdown: z.string().nullable(), lossy: z.boolean() });
const changeResult = activityChangeSchema.omit({ rejectedDocument: true }).extend({
  rejectedDescription: textDocument.optional(),
});
const agentRef = z
  .object({ id: uuid, name: z.string() })
  .nullable()
  .default(null)
  .describe('The agent the token acted as, with its name now; null for a change made in the app.');
const activity = z.object({
  id: uuid,
  kind: z.enum(['created', 'updated']),
  userId: z.string().nullable(),
  viaTokenName: z.string().nullable(),
  agent: agentRef,
  createdAt: timestampSchema,
  changes: z.array(changeResult),
});
const reactionGroup = z.object({
  emoji: z.string(),
  count: z.int(),
  reactors: z.array(
    z.object({
      userId: z.string(),
      viaTokenName: z
        .string()
        .nullable()
        .describe('The token the person reacted through, or null for their own reaction.'),
      agent: agentRef,
    }),
  ),
  byYou: z
    .boolean()
    .describe(
      'The agent this connection acts as has reacted with this emoji, through this connection’s token.',
    ),
});
const commentMentions = z
  .array(commentMentionSchema)
  .default([])
  .describe(
    'The workspace members (person, by user id) and agents (agent, by agent id) the comment @mentions, with their names now, in the order first mentioned.',
  );
const comment = z.object({
  id: uuid,
  userId: z.string().nullable(),
  viaTokenName: z.string().nullable(),
  agent: agentRef,
  byYou: z
    .boolean()
    .default(false)
    .describe('Written as the agent this connection acts as, through any of its tokens.'),
  createdAt: timestampSchema,
  editedAt: timestampSchema.nullable(),
  body: textDocument,
  replyToId: uuid
    .nullable()
    .default(null)
    .describe('The comment on this task this one replies to; null if none, or once it is deleted.'),
  replyTo: z
    .object({
      id: uuid,
      userId: z.string().nullable(),
      viaTokenName: z.string().nullable(),
      agent: agentRef,
      excerpt: z.string().describe('The start of its text, on one line.'),
    })
    .nullable()
    .default(null)
    .describe('Who wrote the comment replied to and how it starts, wherever it is in the pages.'),
  mentions: commentMentions,
  mentionsYou: z
    .boolean()
    .default(false)
    .describe('The comment @mentions the agent this connection’s token belongs to.'),
  repliesToYou: z
    .boolean()
    .default(false)
    .describe(
      'Someone else wrote it in reply to a comment by the agent this connection’s token belongs to.',
    ),
  reactions: z
    .array(reactionGroup)
    .default([])
    .describe('Emoji reactions, grouped by emoji in the order each was first used.'),
});
const attachment = attachmentSchema
  .pick({
    id: true,
    userId: true,
    name: true,
    mimeType: true,
    kind: true,
    size: true,
    width: true,
    height: true,
    durationMs: true,
    frameRate: true,
    createdAt: true,
  })
  .extend({
    commentId: uuid
      .nullable()
      .describe('The comment it is attached to, or null for one on the task itself.'),
    status: attachmentSchema.shape.status.describe(
      'pending until the whole file has reached the server; only a ready one can be read.',
    ),
  });
/** Frames `get_attachment` returns of a video in one call. */
export const MAX_ATTACHMENT_FRAMES = 6;
const status = statusSchema.omit({ projectId: true, workspaceId: true });
const tag = tagSchema
  .pick({ id: true, name: true, parentId: true, color: true, icon: true })
  .extend({ position: positionSchema.nullable() });
const tagWithPath = tag.extend({
  path: z.array(z.string()).describe('Tag names from the root to this tag.'),
});
const uuidPage = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: uuid.nullable(),
  });
const timelinePage = <T extends z.ZodType>(item: T) =>
  z.object({
    items: z.array(item),
    nextCursor: timelineCursor.nullable(),
  });
const change = <T extends z.ZodType>(value: T) => z.strictObject({ before: value, after: value });
const taskWriteResult = z.object({
  task: taskReference,
  operationId: z.uuidv7(),
  changes: z.array(changeResult),
  notice: z
    .string()
    .optional()
    .describe('Something to know about the result, such as a parent that is already closed.'),
});

const taskUpdateFields = z
  .strictObject({
    title: change(taskTitleSchema),
    priority: change(prioritySchema),
    size: change(sizeSchema.nullable()),
    trashed: change(z.boolean()),
    parentId: change(taskRef.nullable()).describe(
      'The parent task, by key or UUID, or null for a top-level task. The parent must be a top-level task of the same project, and a task with subtasks cannot become one.',
    ),
    description: z.strictObject({
      before: uuid.nullable().describe('The descriptionVersion returned with the task.'),
      after: markdown.nullable().describe('The full replacement Markdown, or null to clear it.'),
    }),
  })
  .partial();

const placement = z.strictObject({
  side: z.enum(['before', 'after']),
  neighbor: taskRef,
});
const moveScope = z.strictObject({
  statusId: uuid,
  priority: prioritySchema,
  parentId: uuid.nullable(),
});

const structureId = uuid.toLowerCase();
const structureOperationId = z
  .uuidv7()
  .toLowerCase()
  .describe('Use a new UUIDv7 for each write and reuse it only to retry that same write.');
const structurePlacement = z.strictObject({
  side: z.enum(['before', 'after']),
  neighborId: structureId,
});
const structureResult = <T extends z.ZodType>(item: T) =>
  z.object({
    operationId: z.uuidv7(),
    outcome: z.enum(['applied', 'conflict']),
    current: item,
    conflicts: z
      .array(z.string())
      .describe('Fields whose before values differ from the current values.'),
  });
// A stored result from before THR-281 has no instruction snapshot to replay.
const projectResult = structureResult(project.partial({ instructions: true }));
const instructionEdit = change(instructionsSchema).extend({ operationId: structureOperationId });
const isUuid = (value: string) => z.uuid().safeParse(value).success;
const agentReference = z.string().trim().min(1).max(80);
const agentLook = agentSchema.pick({
  id: true,
  name: true,
  subtitle: true,
  color: true,
  icon: true,
});
// Never the address or the signing secret: an address can itself hold a secret (ADR 0015).
const webhook = z.object({
  id: uuid,
  name: z.string(),
  host: z
    .string()
    .nullable()
    .describe('The receiver’s host. Its full address is shown only in Throw’s Settings.'),
  project: z
    .object({ id: uuid, key: z.string(), name: z.string(), trashed: z.boolean() })
    .nullable()
    .describe('The one project it follows, or null for every project.'),
  agent: z
    .object({ id: uuid, name: z.string() })
    .nullable()
    .describe('The agent it is linked to and wakes, or null for a webhook linked to none.'),
  agentTrigger: webhookAgentTriggerSchema
    .nullable()
    .describe(
      'What wakes the linked agent. mentions: only comments that mention it or reply to it. project_and_mentions: every change in the project, and those comments anywhere. Null without an agent.',
    ),
  changeTypes: z
    .array(webhookChangeTypeSchema)
    .nullable()
    .describe('The kinds of change it follows; null for all.'),
  statusIds: z
    .array(uuid)
    .nullable()
    .describe(
      'Moves into or out of these statuses count; null for every move, empty for none. Other changes count in every status.',
    ),
  statusNames: z.array(z.string()).nullable().describe('The names of statusIds, in order.'),
  ignoreTokenWrites: z.boolean().describe('Skips changes agents make through MCP.'),
  ignoreIntegrationWrites: z.boolean().describe('Skips changes GitHub’s connection makes.'),
  quietWindowSeconds: z
    .int()
    .describe('Waits until nothing it follows has changed for this long; 0 sends at once.'),
  enabled: z.boolean(),
  lastDelivery: z
    .object({
      at: timestampSchema,
      outcome: webhookDeliveryStatusSchema,
      responseStatus: z.int().nullable(),
      error: z.string().nullable(),
    })
    .nullable()
    .describe('How its last delivery went, or null before its first.'),
});
const statusResult = structureResult(status.extend({ defaultStatusId: uuid }));
const tagResult = structureResult(tag);

const projectFields = projectSchema.shape;
const tagFields = tagSchema.shape;
const nonEmpty = (fields: object) => Object.keys(fields).length > 0;

const feedCursor = z.string().describe('The opaque cursor returned by list_changes.');
const feedChange = z.object({
  id: uuid,
  type: z.enum(['task', 'comment', 'project', 'status', 'tag']),
  kind: z.enum(['created', 'updated', 'moved', 'reordered', 'trashed', 'restored', 'deleted']),
  entity: z.object({
    id: uuid,
    projectId: uuid.nullable(),
    projectKey: z.string().nullable(),
    taskId: uuid.nullable(),
    taskKey: z.string().nullable(),
    taskTitle: z.string().nullable(),
  }),
  actor: z.object({ userId: z.string().nullable(), viaToken: z.string().nullable() }),
  changes: z.array(
    z.object({
      field: z.string(),
      before: z.unknown(),
      after: z.unknown(),
      applied: z.boolean().optional(),
      requested: z.unknown().optional(),
      tagId: uuid.optional(),
      relationId: uuid.optional(),
      relation: taskRelationRoleSchema.optional(),
      reason: z.enum(['stale', 'invalid', 'replaced']).optional(),
    }),
  ),
  comment: z
    .object({
      replyToId: uuid
        .nullable()
        .describe('The comment it replies to, while that comment still exists.'),
      mentions: commentMentions,
      mentionsYou: z.boolean().describe('After this change it @mentions your agent.'),
      repliesToYou: z
        .boolean()
        .default(false)
        .describe('Someone else wrote it in reply to a comment by your agent.'),
    })
    .optional()
    .describe('For a comment created or updated: what it replies to and whom it mentions.'),
  createdAt: timestampSchema,
});

export const changeCursorErrorSchema = z.object({
  code: z.literal('cursor_invalid'),
  message: z.string(),
  cursor: feedCursor,
});

/** Normalize offsets before the SQL cast and keep the UTC instant in the supported year range. */
export const changeFeedAfterSchema = z.iso.datetime({ offset: true }).refine((value) => {
  const year = new Date(value).getUTCFullYear();
  return !value.startsWith('0000-') && year >= 1 && year <= 9999;
}, 'Use a timestamp between years 0001 and 9999.');

export const mcpTools = {
  list_changes: {
    input: z.strictObject({
      since: z.union([feedCursor, z.strictObject({ after: changeFeedAfterSchema })]).optional(),
      includeOwn: z.boolean().default(false),
      mentionedOnly: z
        .boolean()
        .default(false)
        .describe(
          'Only comments created or edited to @mention your agent (mentionsYou), and comments others create in reply to your agent’s comments (repliesToYou). The cursor still moves past every other change.',
        ),
      limit: z.int().min(1).max(50).default(20),
    }),
    output: z.object({ changes: z.array(feedChange), cursor: feedCursor, hasMore: z.boolean() }),
  },
  list_workspaces: {
    input: z.strictObject({}),
    output: z.object({ items: z.array(workspace) }),
  },
  list_projects: {
    input: pageInput.extend({ includeTrashed: z.boolean().default(false) }),
    output: uuidPage(project),
  },
  list_statuses: {
    input: pageInput.extend({ projectId: uuid }),
    output: uuidPage(status),
  },
  list_tags: {
    input: pageInput.extend({ projectId: uuid }),
    output: uuidPage(tagWithPath),
  },
  update_workspace_instructions: {
    input: instructionEdit,
    output: structureResult(workspace),
  },
  update_agent_instructions: {
    input: instructionEdit.extend({
      agent: agentReference
        .optional()
        .describe('Target name or UUID. Defaults to the acting agent.'),
    }),
    output: structureResult(
      z.object({ id: uuid, name: z.string(), instructions: z.string().nullable() }),
    ),
  },
  update_agent: {
    input: z
      .strictObject({
        operationId: structureOperationId,
        agent: agentReference
          .optional()
          .describe(
            'Target name or UUID, only a UUID when you change a name. Defaults to the acting agent.',
          ),
        changes: z
          .strictObject({
            name: change(agentNameSchema),
            subtitle: change(agentSubtitleSchema).describe(
              'Its role in a few words, such as “Reviews PRs”; null for none.',
            ),
            color: change(colorSchema.nullable()),
            icon: z.strictObject({
              before: z.string().nullable(),
              after: agentIconSchema.describe('A bundled project icon’s name, or null.'),
            }),
          })
          .partial()
          .refine(nonEmpty, 'Supply a change.'),
      })
      // A retry sent after the rename would not find the agent under its old name.
      .refine(({ agent, changes }) => !agent || !changes.name || isUuid(agent), {
        path: ['agent'],
        message: 'To change a name, pass agent as its UUID, so that a retry still finds it.',
      }),
    output: structureResult(agentLook),
  },
  list_webhooks: {
    input: pageInput,
    output: uuidPage(webhook),
  },
  update_webhook: {
    input: z.strictObject({
      operationId: structureOperationId,
      webhookId: structureId,
      changes: z
        .strictObject({
          name: z.strictObject({ before: z.string(), after: webhookNameSchema }),
          changeTypes: change(webhookChangeTypesSchema.nullable()).describe(
            'The whole list of kinds to follow, or null for all.',
          ),
          statusIds: z
            .strictObject({
              before: z.array(structureId).nullable(),
              after: webhookStatusIdsSchema.nullable(),
            })
            .describe('The whole list of its project’s statuses, or null for every move.'),
          ignoreTokenWrites: change(z.boolean()),
          ignoreIntegrationWrites: change(z.boolean()),
          quietWindowSeconds: change(webhookQuietWindowSchema),
          enabled: change(z.boolean()),
        })
        .partial()
        .refine(nonEmpty, 'Supply a change.'),
    }),
    output: structureResult(webhook).extend({
      notice: z.string().optional().describe('Something to know about what the change does.'),
    }),
  },
  create_project: {
    input: z.strictObject({
      operationId: structureOperationId,
      name: projectFields.name,
      key: projectKeySchema
        .optional()
        .describe(
          'Proposed key: 1–6 uppercase letters or digits, starting with a letter. Defaults to a key derived from the name.',
        ),
      color: projectFields.color.optional(),
      icon: projectFields.icon.optional(),
      instructions: instructionsSchema.optional(),
    }),
    output: projectResult,
  },
  update_project: {
    input: z.strictObject({
      operationId: structureOperationId,
      projectId: structureId,
      changes: z
        .strictObject({
          name: change(projectFields.name),
          key: z.strictObject({ before: storedProjectKeySchema, after: projectKeySchema }),
          color: change(projectFields.color),
          icon: change(projectFields.icon),
          priorityNames: change(projectFields.priorityNames),
          instructions: change(instructionsSchema),
        })
        .partial()
        .refine(nonEmpty, 'Supply a change.'),
    }),
    output: projectResult,
  },
  move_project: {
    input: z.strictObject({
      operationId: structureOperationId,
      projectId: structureId,
      before: z.strictObject({ position: positionSchema }),
      placement: structurePlacement,
    }),
    output: projectResult,
  },
  create_status: {
    input: z.strictObject({
      operationId: structureOperationId,
      projectId: structureId,
      name: statusSchema.shape.name,
      category: statusCategorySchema,
      color: statusSchema.shape.color,
    }),
    output: statusResult,
  },
  update_status: {
    input: z.strictObject({
      operationId: structureOperationId,
      statusId: structureId,
      changes: z
        .strictObject({
          name: change(statusSchema.shape.name),
          color: change(statusSchema.shape.color.unwrap()),
          defaultStatusId: change(structureId).describe(
            'Use the current category default UUID as before, and this status UUID as after.',
          ),
        })
        .partial()
        .refine(nonEmpty, 'Supply a change.'),
    }),
    output: statusResult,
  },
  move_status: {
    input: z.strictObject({
      operationId: structureOperationId,
      statusId: structureId,
      before: z.strictObject({ position: positionSchema }),
      placement: structurePlacement,
    }),
    output: statusResult,
  },
  create_tag: {
    input: z.strictObject({
      operationId: structureOperationId,
      projectId: structureId,
      name: tagFields.name,
      parentId: structureId.nullable().default(null),
      color: tagFields.color.default(null),
      icon: tagFields.icon.default(null),
    }),
    output: tagResult,
  },
  update_tag: {
    input: z.strictObject({
      operationId: structureOperationId,
      tagId: structureId,
      changes: z
        .strictObject({
          name: change(tagFields.name),
          parentId: change(structureId.nullable()),
          color: change(tagFields.color),
          icon: change(tagFields.icon),
        })
        .partial()
        .refine(nonEmpty, 'Supply a change.'),
    }),
    output: tagResult,
  },
  move_tag: {
    input: z.strictObject({
      operationId: structureOperationId,
      tagId: structureId,
      before: z.strictObject({
        position: positionSchema.nullable(),
        parentId: structureId.nullable(),
      }),
      placement: structurePlacement,
    }),
    output: tagResult,
  },
  list_github_releases: {
    input: pageInput.extend({
      projectId: uuid,
      cursor: z.object({ id: uuid, publishedAt: timestampSchema.nullable() }).optional(),
    }),
    output: githubReleasesResponseSchema.extend({
      nextCursor: z.object({ id: uuid, publishedAt: timestampSchema.nullable() }).nullable(),
    }),
  },
  bind_task_release: {
    input: z.strictObject({ task: taskRef, releaseId: uuid }),
    output: releaseBindingResponseSchema,
  },
  unbind_task_release: {
    input: z.strictObject({ task: taskRef, releaseId: uuid }),
    output: releaseBindingResponseSchema,
  },
  list_tasks: {
    input: pageInput.extend({
      release: z.string().min(1).optional(),
      unreleased: z.boolean().optional(),
      query: z.string().trim().min(1).max(200).optional(),
      projectId: uuid.optional(),
      statusId: uuid.optional(),
      category: statusCategorySchema.optional(),
      priority: prioritySchema.optional(),
      size: sizeSchema
        .nullable()
        .optional()
        .describe('Filter by size, or pass null for unsized tasks.'),
      tagId: uuid.optional(),
      parent: taskRef.nullable().optional().describe('Use null to return top-level tasks only.'),
      trash: z.enum(['active', 'trashed', 'all']).default('active'),
    }),
    output: uuidPage(task),
  },
  link_github: {
    input: z.strictObject({ task: taskRef, ...linkGithubRequestSchema.shape }),
    output: z.object({ link: taskGithubLinkSchema, txid: z.number().nullable() }),
  },
  unlink_github: {
    input: z.strictObject({ task: taskRef, linkId: uuid }),
    output: z.object({ txid: z.number().nullable() }),
  },
  get_task: {
    input: z.strictObject({
      task: taskRef,
      subtasks: pageInput.default({ limit: 20 }),
      attachments: pageInput.default({ limit: 20 }),
      comments: timelinePageInput,
      history: timelinePageInput,
    }),
    output: z.object({
      task: task.extend({
        description: textDocument,
        descriptionVersion: uuid.nullable(),
        secondaryTagIds: z.array(uuid),
        blocked: z
          .boolean()
          .describe('A blocking task is still open and out of the trash. Informational only.'),
      }),
      relations: z.array(relation),
      githubReleases: z.array(githubReleaseSchema).default([]),
      githubLinks: z.array(taskGithubLinkSchema).default([]),
      subtasks: uuidPage(task),
      attachments: uuidPage(attachment).describe(
        'Files on the task and its comments. Read one with get_attachment.',
      ),
      comments: timelinePage(comment),
      history: timelinePage(activity),
    }),
  },
  get_attachment: {
    input: z.strictObject({
      attachment: uuid.toLowerCase().describe('An attachment id from get_task.'),
      at: z
        .array(z.number().min(0).max(1_000_000))
        .min(1)
        .max(MAX_ATTACHMENT_FRAMES)
        .optional()
        .describe('For a video: the moments to show, in seconds, instead of evenly spaced ones.'),
    }),
    output: z.object({
      task: taskReference.extend({ effectivelyTrashed: z.boolean() }),
      attachment,
      download: z
        .object({ url: z.url(), expiresAt: timestampSchema })
        .describe(
          'The original file, byte for byte. The link needs no credentials and opens only this file, so share it with care. It takes range requests.',
        ),
      shown: z
        .array(
          z.object({
            width: z.int(),
            height: z.int(),
            atSeconds: z.number().nullable().describe('The moment of a video; null for an image.'),
            sinceSeconds: z
              .number()
              .nullable()
              .describe(
                'When that picture came on the screen. Well before atSeconds, nothing changed in between, or the video had ended.',
              ),
          }),
        )
        .describe('The pictures in this answer, in order. They can be smaller than the original.'),
      notice: z
        .string()
        .optional()
        .describe('Why there is less to see here than you might expect.'),
    }),
  },
  create_task: {
    input: z.strictObject({
      operationId,
      projectId: uuid,
      title: taskTitleSchema,
      description: markdown.optional(),
      statusId: uuid.optional(),
      priority: prioritySchema.optional(),
      size: sizeSchema
        .nullable()
        .optional()
        .describe('T-shirt size (1–5: XS, S, M, L, XL), or null.'),
      parent: taskRef.optional().describe('Supply a top-level parent to make this a subtask.'),
      primaryTagId: uuid.optional(),
      secondaryTagIds: z.array(uuid).max(100).optional(),
    }),
    output: taskWriteResult,
  },
  update_task: {
    input: z.strictObject({
      operationId,
      task: taskRef,
      changes: taskUpdateFields.refine(
        (fields) => Object.keys(fields).length > 0,
        'Supply a change.',
      ),
    }),
    output: taskWriteResult,
  },
  move_task: {
    input: z
      .strictObject({
        operationId,
        task: taskRef,
        before: moveScope.describe('The task status, priority and parentId you read.'),
        statusId: uuid.optional().describe('The destination status, from list_statuses.'),
        placement: placement.optional(),
      })
      .refine((input) => !!(input.statusId || input.placement), 'Supply a statusId or placement.'),
    output: taskWriteResult,
  },
  set_task_tags: {
    input: z
      .strictObject({
        operationId,
        task: taskRef,
        primaryTagId: change(uuid.nullable()).optional(),
        secondaryTags: secondaryTagChangesSchema.max(100).optional(),
      })
      .refine((input) => !!(input.primaryTagId || input.secondaryTags), 'Supply a tag change.'),
    output: taskWriteResult,
  },
  add_task_relation: {
    input: z.strictObject({
      operationId,
      task: taskRef,
      relation: relationRole,
      other: taskRef.describe('Any task in this workspace, in this or another project.'),
    }),
    output: z.object({
      operationId: z.uuidv7(),
      outcome: z
        .enum(['added', 'existing'])
        .describe('existing: the tasks were already linked this way, by another relation.'),
      relation,
    }),
  },
  remove_task_relation: {
    input: z
      .strictObject({
        operationId,
        relationId: uuid.optional().describe('A relation id from get_task.'),
        task: taskRef.optional(),
        relation: relationRole.optional(),
        other: taskRef.optional(),
      })
      .refine(
        (input) => !!input.relationId || !!(input.task && input.relation && input.other),
        'Supply a relationId, or task, relation and other.',
      ),
    output: z.object({
      operationId: z.uuidv7(),
      outcome: z.enum(['removed', 'absent']),
      relationId: uuid.nullable(),
    }),
  },
  add_comment: {
    input: z.strictObject({
      operationId,
      task: taskRef,
      body: markdown.describe(
        'Markdown. Mention a workspace member or agent by writing @ and their name, such as @Throw Orchestrator; a name two participants share, or none, stays text.',
      ),
      replyToId: uuid
        .optional()
        .describe('A comment id on the same task, from get_task, to reply to it.'),
    }),
    output: z.object({ task: taskReference, commentId: uuid, operationId: z.uuidv7() }),
  },
  add_comment_reaction: {
    input: z.strictObject({
      operationId,
      commentId: uuid.describe('A comment id from get_task.'),
      emoji: reactionEmojiSchema.describe('One emoji, such as 👀 or 👍.'),
    }),
    output: z.object({
      operationId: z.uuidv7(),
      outcome: z
        .enum(['added', 'existing'])
        .describe('existing: this token had already reacted with this emoji.'),
      reactionId: uuid,
      emoji: z.string(),
    }),
  },
  remove_comment_reaction: {
    input: z.strictObject({
      operationId,
      commentId: uuid.describe('A comment id from get_task.'),
      emoji: reactionEmojiSchema,
    }),
    output: z.object({
      operationId: z.uuidv7(),
      outcome: z.enum(['removed', 'absent']),
      reactionId: uuid.nullable(),
    }),
  },
};

/**
 * The agent one call of a shared token acts as (THR-237): a name (any case) or id from
 * list_agents. Tools take it only on a shared token's connection.
 */
export const asAgentSchema = agentReference;

const listedAgent = z.object({
  id: uuid,
  name: z.string(),
  subtitle: z.string().nullable(),
  color: colorSchema.nullable(),
  icon: z.string().nullable(),
  paused: z.boolean().describe('Calls as a paused agent are refused until its people resume it.'),
  access: agentAccessSchema,
  projectScope: z.enum(['all', 'selected']),
  projectIds: z
    .array(uuid)
    .nullable()
    .describe('The projects it reaches; null for every project in the workspace.'),
  instructions: z
    .string()
    .nullable()
    .describe('Its role instructions. Follow them when acting as it.'),
});

/** Tools only a shared token's connection lists (THR-237). */
export const mcpAgentTools = {
  list_agents: {
    input: z.strictObject({}),
    output: z.object({
      defaultAgentId: uuid
        .nullable()
        .describe('The agent a call without asAgent acts as; null when every call names one.'),
      agents: z.array(listedAgent),
    }),
  },
};

export type McpToolName = keyof typeof mcpTools;
export type McpInput<T extends McpToolName> = z.output<(typeof mcpTools)[T]['input']>;
export type McpOutput<T extends McpToolName> = z.output<(typeof mcpTools)[T]['output']>;
export type McpAgentToolOutput = z.output<(typeof mcpAgentTools)['list_agents']['output']>;

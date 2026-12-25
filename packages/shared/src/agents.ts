import { z } from 'zod';
import { agentChangeSchema, undoneChangeSchema } from './agentChanges';
import { colorSchema } from './colors';
import { instructionsSchema } from './instructions';
import { CUSTOM_PROJECT_ICON_PREFIX } from './projectIcons';
import { timestampSchema } from './sync';

/**
 * Agents (docs/data-model.md, "Agent", THR-201): the roles a person's MCP clients act as in a
 * workspace, named apart from the tokens they connect with. A token's name says which machine
 * or harness it is (`T3 Code laptop`); its agent's says who it is (`Reviewer`), and comments
 * mention, quote and badge the agent.
 */

/**
 * A token's or agent's name: one line of up to 80 characters, without control characters or
 * the Unicode line and paragraph separators.
 */
export const connectionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

export const agentNameSchema = connectionNameSchema;

/** The longest role line under an agent's name. */
export const MAX_AGENT_SUBTITLE_LENGTH = 80;

/** A short role line, such as "Reviews PRs and specs"; null when blank. */
export const agentSubtitleSchema = z
  .string()
  .trim()
  .max(MAX_AGENT_SUBTITLE_LENGTH)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u)
  .nullable()
  .transform((text) => text || null);

/** A bundled project icon's name. Agents have no uploaded images. */
export const agentIconSchema = z
  .string()
  .min(1)
  .max(40)
  .refine((icon) => !icon.startsWith(CUSTOM_PROJECT_ICON_PREFIX), 'Choose a bundled icon')
  .nullable();

/** How a client that connects is placed: an existing agent, or one of a name (made if new). */
export const agentChoiceSchema = z.union([
  z.strictObject({ id: z.uuid() }),
  z.strictObject({ name: agentNameSchema }),
]);
export type AgentChoice = z.infer<typeof agentChoiceSchema>;

/**
 * What an agent's clients may do over MCP (THR-215), widest last. Each tier adds to the one
 * before it: `read_comment` reads its projects and comments and reacts; `contributor` also
 * writes tasks (creating, editing, moving, tagging, relating, linking and releasing them);
 * `full` also manages projects, statuses, tag definitions and instructions within its scope.
 */
export const AGENT_ACCESS_TIERS = ['read_comment', 'contributor', 'full'] as const;
export const agentAccessSchema = z.enum(AGENT_ACCESS_TIERS);
export type AgentAccess = z.infer<typeof agentAccessSchema>;

/** How Settings and MCP's refusals name each tier. */
export const AGENT_ACCESS_LABELS: Record<AgentAccess, string> = {
  read_comment: 'Read & comment',
  contributor: 'Contributor',
  full: 'Full',
};

/** Whether an agent of tier `access` may use what `needed` allows. */
export const accessAllows = (access: AgentAccess, needed: AgentAccess) =>
  AGENT_ACCESS_TIERS.indexOf(access) >= AGENT_ACCESS_TIERS.indexOf(needed);

/** The most projects an agent's allowlist names. */
export const MAX_AGENT_PROJECTS = 200;

/**
 * The projects an agent's clients reach: null for every project in the workspace, now and
 * later, or the ids of an allowlist (which may be empty, reaching none).
 */
export const agentProjectIdsSchema = z
  .array(z.uuid())
  .max(MAX_AGENT_PROJECTS)
  .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))])
  .nullable();

/**
 * Which agents a token or app acts as (THR-237): `pinned` to one; `selected` acts per call as
 * one of an allowlist; `all` as any of its owner's agents in its workspace, now and later. A
 * shared (`selected` or `all`) one names its agent with each MCP call (`asAgent`), or falls
 * back on its default agent when it has one.
 */
export const AGENT_SCOPES = ['pinned', 'selected', 'all'] as const;
export const agentScopeSchema = z.enum(AGENT_SCOPES);
export type AgentScope = z.infer<typeof agentScopeSchema>;

/** One credential an agent connects with: a static token or an app signed in through OAuth. */
export const agentConnectionSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['token', 'app']),
  name: z.string(),
  /** The app's own name, for an OAuth connection. */
  clientName: z.string().nullable(),
  createdAt: timestampSchema,
  /** When it last reached the MCP endpoint, to the minute; null if it never has. */
  lastUsedAt: timestampSchema.nullable(),
});
export type AgentConnection = z.infer<typeof agentConnectionSchema>;

/** An agent as its owner manages it in Settings. */
export const agentSchema = z.object({
  id: z.uuid(),
  workspaceId: z.uuid(),
  name: z.string(),
  subtitle: z.string().nullable(),
  color: colorSchema.nullable(),
  icon: z.string().nullable(),
  /** Role instructions, read by its clients over MCP after the workspace's. */
  instructions: z.string().nullable(),
  /** A paused agent's clients are refused until it is resumed; its tokens are kept. */
  paused: z.boolean(),
  /** Defaults for a server from before access tiers (ADR 0003), which grants full access. */
  access: agentAccessSchema.default('full'),
  /** Null reaches every project; otherwise its allowlist. An older server reaches all. */
  projectIds: z.array(z.uuid()).nullable().default(null),
  createdAt: timestampSchema,
  /** The tokens and apps pinned to it: moved, revoked or merged with it. */
  connections: z.array(agentConnectionSchema),
  /**
   * Shared tokens and apps (THR-237) that may act as it among other agents. They stay when it
   * is deleted, without it. Empty from a server without the `multiAgentTokens` capability.
   */
  sharedConnections: z
    .array(
      agentConnectionSchema.extend({
        agentScope: agentScopeSchema.exclude(['pinned']),
        /** It acts as this agent when a call names none. */
        isDefault: z.boolean(),
      }),
    )
    .default([]),
  /** What agents changed about it over MCP, newest first. Absent from servers before THR-332. */
  agentChanges: z.array(agentChangeSchema).default([]),
});
export type Agent = z.infer<typeof agentSchema>;

/** `GET /api/agents?workspaceId=`: the signed-in person's agents in one workspace. */
export const agentsResponseSchema = z.object({ agents: z.array(agentSchema) });
export type AgentsResponse = z.infer<typeof agentsResponseSchema>;

export const createAgentSchema = z.strictObject({
  workspaceId: z.uuid(),
  name: agentNameSchema,
  subtitle: agentSubtitleSchema.optional(),
  color: colorSchema.nullable().optional(),
  icon: agentIconSchema.optional(),
  instructions: instructionsSchema.optional(),
});
export type CreateAgent = z.input<typeof createAgentSchema>;

/**
 * Changes the fields it names. Pausing or resuming, and a change of access or projects, takes
 * effect on the next MCP request. Send `access` and `projectIds` only to a server with the
 * `agentAccess` capability: an older one refuses fields it does not know.
 */
export const updateAgentSchema = createAgentSchema.omit({ workspaceId: true }).partial().extend({
  paused: z.boolean().optional(),
  access: agentAccessSchema.optional(),
  projectIds: agentProjectIdsSchema.optional(),
  undoes: undoneChangeSchema,
});
export type UpdateAgent = z.input<typeof updateAgentSchema>;

/** Folds one agent into another: its connections, attribution and mentions move over. */
export const mergeAgentSchema = z.strictObject({ intoId: z.uuid() });
export type MergeAgent = z.infer<typeof mergeAgentSchema>;

/** What a token list or consent page offers to pick from (no instructions or connections). */
export const agentOptionSchema = agentSchema
  .pick({
    id: true,
    workspaceId: true,
    name: true,
    subtitle: true,
    color: true,
    icon: true,
    paused: true,
  })
  .extend({
    /**
     * The tokens and apps that act as it: pinned to it, or shared with it as their default
     * (THR-237). Said here rather than on each token, whose schema older apps read strictly
     * (ADR 0003).
     */
    tokenIds: z.array(z.uuid()).default([]),
  });
export type AgentOption = z.infer<typeof agentOptionSchema>;

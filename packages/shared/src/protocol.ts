import { z } from 'zod';

/** Change only for incompatible API/sync contracts; see docs/decisions/0003-api-compatibility.md. */
export const API_PROTOCOL_VERSION = 1;
/** On a request, the protocol the client speaks. On an answer, the mark that Throw itself gave it. */
export const API_PROTOCOL_HEADER = 'X-Throw-Protocol';

export const protocolRangeSchema = z
  .object({ min: z.number().int().positive(), max: z.number().int().positive() })
  .refine(({ min, max }) => min <= max, 'Invalid protocol range');
export type ProtocolRange = z.infer<typeof protocolRangeSchema>;

export const compatibilitySchema = protocolRangeSchema.safeExtend({
  taskSize: z.boolean().default(false),
  statusColor: z.boolean().default(false),
  githubTaskLinks: z.boolean().default(false),
  adminUsers: z.boolean().default(false),
  mcpOauth: z.boolean().default(false),
  githubReleases: z.boolean().default(false),
  workflowInstructions: z.boolean().default(false),
  /** Full agents can edit workflow and role instructions over MCP (THR-281). */
  mcpInstructionWrites: z.boolean().default(false),
  /** Full agents can edit webhooks' filters and agents' names and looks over MCP (THR-332). */
  mcpSettingWrites: z.boolean().default(false),
  commentReactions: z.boolean().default(false),
  customProjectIcons: z.boolean().default(false),
  reminders: z.boolean().default(false),
  commentReplies: z.boolean().default(false),
  /** Per-agent access tiers and project scopes (THR-215). */
  agentAccess: z.boolean().default(false),
  /** The `link-previews` shape and `/api/link-previews` (ADR 0020). */
  linkPreviews: z.boolean().default(false),
  /**
   * Tokens and apps shared by several agents (THR-237): `agentScope`, `allowedAgentIds` and a
   * nullable `agent` on creation, approval and `PATCH`, and `agentGrants` beside the lists.
   */
  multiAgentTokens: z.boolean().default(false),
  /** The `comment-reads` shape and `/api/comment-reads`, read state across devices (THR-240). */
  commentReads: z.boolean().default(false),
  notifications: z.boolean().default(false),
  /**
   * `/api/attachments` (ADR 0025), while the server has somewhere lasting to keep files. A
   * server that takes them says false until its operator mounts a volume for them.
   */
  attachments: z.boolean().default(false),
  /** The `attachments` shape, which a server has whether or not it can keep files now. */
  attachmentSync: z.boolean().default(false),
});

export const SUPPORTED_API_PROTOCOLS: ProtocolRange = { min: 1, max: API_PROTOCOL_VERSION };

export type CompatibilityIssue = 'client-too-old' | 'server-too-old';
export function protocolCompatibility(
  version: number,
  range: ProtocolRange,
): CompatibilityIssue | null {
  if (version < range.min) return 'client-too-old';
  if (version > range.max) return 'server-too-old';
  return null;
}

export const protocolErrorSchema = z.object({
  code: z.literal('INCOMPATIBLE_PROTOCOL'),
  error: z.string(),
  protocol: protocolRangeSchema,
});
export type ProtocolError = z.infer<typeof protocolErrorSchema>;

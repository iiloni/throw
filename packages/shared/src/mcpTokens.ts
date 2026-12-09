import { z } from 'zod';
import { agentChoiceSchema, agentOptionSchema, connectionNameSchema } from './agents';
import { timestampSchema } from './sync';

export const createMcpTokenSchema = z.strictObject({
  workspaceId: z.uuid(),
  /** The machine or harness it is for, such as "T3 Code laptop". */
  name: connectionNameSchema,
  /**
   * The agent it acts as. Without one it joins its owner's agent of the token's name, or
   * starts one. Sent only to a server that lists `agents`; an older one refuses it.
   */
  agent: agentChoiceSchema.optional(),
});

/** Renames a static token; the same name rules as creating one. Its agent stays. */
export const updateMcpTokenSchema = createMcpTokenSchema.pick({ name: true });

export const mcpTokenSchema = createMcpTokenSchema.omit({ agent: true }).extend({
  id: z.uuid(),
  createdAt: timestampSchema,
});

export const mcpTokensResponseSchema = z.object({
  tokens: z.array(mcpTokenSchema),
  workspaces: z.array(z.object({ id: z.uuid(), name: z.string() })),
  /** Whether the server renames tokens (`PATCH /api/mcp-tokens/:id`); an older one omits it. */
  canRename: z.boolean().default(false),
  /**
   * The person's agents in those workspaces, to pick from when creating a token. Absent from
   * a server whose agents are named by their tokens, which takes no `agent`.
   */
  agents: z.array(agentOptionSchema).optional(),
});

export const createMcpTokenResponseSchema = z.object({
  token: z.string(),
  metadata: mcpTokenSchema,
  /** The person's agents after the token joined or started one; absent from older servers. */
  agents: mcpTokensResponseSchema.shape.agents,
});

export type CreateMcpToken = z.infer<typeof createMcpTokenSchema>;
export type UpdateMcpToken = z.infer<typeof updateMcpTokenSchema>;
export type McpToken = z.infer<typeof mcpTokenSchema>;
export type McpTokensResponse = z.infer<typeof mcpTokensResponseSchema>;

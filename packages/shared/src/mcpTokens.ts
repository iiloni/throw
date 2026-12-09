import { z } from 'zod';
import {
  agentChoiceSchema,
  agentOptionSchema,
  agentScopeSchema,
  connectionNameSchema,
} from './agents';
import { timestampSchema } from './sync';

/** The most agents a `selected` token's allowlist names. */
export const MAX_TOKEN_AGENTS = 200;

/** A `selected` token's agents, by id: at least one, each named once. */
export const allowedAgentIdsSchema = z
  .array(z.uuid())
  .min(1)
  .max(MAX_TOKEN_AGENTS)
  .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]);

/**
 * Which agents a token or app acts as (THR-237). Send them only to a server with the
 * `multiAgentTokens` capability; an older one refuses fields it does not know.
 */
const agentGrantFields = {
  /** `pinned` (the default) acts as `agent` alone; `selected` and `all` are shared. */
  agentScope: agentScopeSchema.optional(),
  /** The agents a `selected` token may act as. Only with `selected`. */
  allowedAgentIds: allowedAgentIdsSchema.optional(),
  /**
   * A pinned token's agent. Without one it joins its owner's agent of the token's name, or
   * starts one (older clients send none). A shared token's default agent, which a call that
   * names none acts as: null or absent for none, so every call names its agent. A `selected`
   * token's default is one of `allowedAgentIds`, by id.
   */
  agent: agentChoiceSchema.nullable().optional(),
};

type AgentGrantFields = {
  agentScope?: z.infer<typeof agentScopeSchema>;
  allowedAgentIds?: string[];
  agent?: z.infer<typeof agentChoiceSchema> | null;
};

/** The rules between a grant's fields, which a single field's schema cannot say. */
function checkAgentGrant(grant: AgentGrantFields, context: z.RefinementCtx) {
  const scope = grant.agentScope ?? 'pinned';
  const issue = (message: string, path: string) =>
    context.addIssue({ code: 'custom', message, path: [path] });
  if (scope === 'selected' && grant.allowedAgentIds === undefined)
    issue('Choose the agents a selected token may act as', 'allowedAgentIds');
  if (scope !== 'selected' && grant.allowedAgentIds !== undefined)
    issue('Only a selected token lists its agents', 'allowedAgentIds');
  if (scope === 'pinned' && grant.agent === null)
    issue('A pinned token acts as one agent', 'agent');
  if (scope === 'selected' && grant.agent) {
    const id = 'id' in grant.agent ? grant.agent.id.toLowerCase() : null;
    if (id === null || !grant.allowedAgentIds?.includes(id))
      issue('Choose the default among the token’s agents', 'agent');
  }
}

const mcpTokenFields = z.strictObject({
  workspaceId: z.uuid(),
  /** The machine or harness it is for, such as "T3 Code laptop". */
  name: connectionNameSchema,
  ...agentGrantFields,
});

export const createMcpTokenSchema = mcpTokenFields.superRefine(checkAgentGrant);

/**
 * Renames a static token (the same name rules as creating one), changes the agents a token or
 * app acts as, or both. A change of agents states the whole grant: `agentScope` with its
 * `allowedAgentIds` and `agent`, as on creation. Older servers take `name` alone.
 */
export const updateMcpTokenSchema = z
  .strictObject({ name: connectionNameSchema.optional(), ...agentGrantFields })
  .superRefine((update, context) => {
    const changesAgents =
      update.agentScope !== undefined ||
      update.allowedAgentIds !== undefined ||
      update.agent !== undefined;
    if (update.name === undefined && !changesAgents)
      context.addIssue({ code: 'custom', message: 'Nothing to change', path: [] });
    if (changesAgents && update.agentScope === undefined)
      context.addIssue({
        code: 'custom',
        message: 'Send agentScope with a change of agents',
        path: ['agentScope'],
      });
    else if (changesAgents) checkAgentGrant(update, context);
  });

export const mcpTokenSchema = mcpTokenFields
  .pick({ workspaceId: true, name: true })
  .extend({ id: z.uuid(), createdAt: timestampSchema });

/**
 * The agents one token or app acts as (THR-237). Listed beside the tokens rather than on each,
 * whose schema older apps read strictly (ADR 0003).
 */
export const agentGrantSchema = z.object({
  tokenId: z.uuid(),
  agentScope: agentScopeSchema,
  /** The pinned agent, or a shared token's default; null when every call names its agent. */
  agentId: z.uuid().nullable(),
  /** A `selected` token's agents; empty for the other scopes. */
  allowedAgentIds: z.array(z.uuid()),
});
export type AgentGrant = z.infer<typeof agentGrantSchema>;

/** The grants beside a list; empty from a server without the `multiAgentTokens` capability. */
export const agentGrantsSchema = z.array(agentGrantSchema).default([]);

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
  agentGrants: agentGrantsSchema,
});

export const createMcpTokenResponseSchema = z.object({
  token: z.string(),
  metadata: mcpTokenSchema,
  /** The person's agents after the token joined or started one; absent from older servers. */
  agents: mcpTokensResponseSchema.shape.agents,
  /** The new token's agents; absent from a server without `multiAgentTokens`. */
  agentGrant: agentGrantSchema.optional(),
});

export type CreateMcpToken = z.infer<typeof createMcpTokenSchema>;
export type UpdateMcpToken = z.infer<typeof updateMcpTokenSchema>;
export type McpToken = z.infer<typeof mcpTokenSchema>;
export type McpTokensResponse = z.infer<typeof mcpTokensResponseSchema>;

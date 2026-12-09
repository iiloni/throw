import { z } from 'zod';
import { createMcpTokenSchema, mcpTokenSchema, mcpTokensResponseSchema } from './mcpTokens';
import { timestampSchema } from './sync';

export const oauthApprovalSchema = createMcpTokenSchema;
export const oauthCallbackSchema = z.object({ callbackUrl: z.url() });
export const oauthConsentSchema = z.object({
  clientId: z.string(),
  clientName: z.string(),
  clientDomain: z.string().nullable(),
  redirectHost: z.string(),
  scope: z.literal('mcp'),
  workspaces: mcpTokensResponseSchema.shape.workspaces,
  /** The person's agents in those workspaces. Absent on a server that takes no `agent`. */
  agents: mcpTokensResponseSchema.shape.agents,
});
export const oauthGrantSchema = mcpTokenSchema.extend({
  clientId: z.string(),
  clientName: z.string(),
  /** The grant's newest write that is still in history. Absent on older servers. */
  lastChangeAt: timestampSchema.nullable().optional(),
  /** When its sign-in runs out, null once it has. Absent on older servers. */
  expiresAt: timestampSchema.nullable().optional(),
});
export const oauthGrantsSchema = z.object({ grants: z.array(oauthGrantSchema) });

/** The host a client identified itself with. Clients registered without one have none. */
export function oauthClientDomain(clientId: string) {
  return clientId.startsWith('https://') ? new URL(clientId).host : null;
}

export type OauthApproval = z.infer<typeof oauthApprovalSchema>;
export type OauthConsent = z.infer<typeof oauthConsentSchema>;
export type OauthGrant = z.infer<typeof oauthGrantSchema>;

import { z } from 'zod';
import { timestampSchema } from './sync';

/**
 * What agents changed about a webhook or an agent over MCP (THR-332, ADR 0014), so its owner can
 * see it in Settings and put it back. Only the latest few of each are kept.
 */
export const MAX_AGENT_CHANGES = 5;

export const agentChangeSchema = z.object({
  id: z.uuid(),
  /** Who made it: the agent's name now, or the one it had if it is gone since. */
  agent: z.object({ id: z.uuid(), name: z.string() }),
  viaTokenName: z.string(),
  /** The settings it changed, by their name in the webhook's or agent's own update. */
  fields: z.array(z.object({ field: z.string(), before: z.unknown(), after: z.unknown() })),
  createdAt: timestampSchema,
});
export type AgentChange = z.infer<typeof agentChangeSchema>;

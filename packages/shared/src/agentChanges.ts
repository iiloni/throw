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

/**
 * Sent with the old values when an edit in Settings undoes an agent's change, by the change's id:
 * the server refuses it with 409 unless every setting is still as the agent left it. Only servers
 * that list changes are sent it.
 */
export const undoneChangeSchema = z.uuid().optional();

/** Lists are sets here (kinds of change, statuses), so their order says nothing. */
const comparable = (value: unknown) =>
  JSON.stringify(Array.isArray(value) ? [...value].sort() : (value ?? null));

/** Whether every setting a change made is still as it left it, so undoing it undoes nothing newer. */
export const changeStands = (fields: AgentChange['fields'], current: object) =>
  fields.length > 0 &&
  fields.every(({ field, after }) => comparable(Reflect.get(current, field)) === comparable(after));

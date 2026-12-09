import { expect, test } from 'vitest';
import { updateOauthGrantSchema } from './mcpOauth';
import { createMcpTokenSchema, mcpTokensResponseSchema, updateMcpTokenSchema } from './mcpTokens';

const workspaceId = '0199a0a0-0000-7000-8000-000000000001';
const lead = '0199a0a0-0000-7000-8000-0000000000a1';
const critic = '0199a0a0-0000-7000-8000-0000000000a2';
const valid = (schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

test('creates a pinned token as before, and shared ones by scope', () => {
  const base = { workspaceId, name: 'Harness' };
  expect(valid(createMcpTokenSchema, base)).toBe(true);
  expect(valid(createMcpTokenSchema, { ...base, agent: { name: 'Lead' } })).toBe(true);
  expect(valid(createMcpTokenSchema, { ...base, agentScope: 'pinned', agent: null })).toBe(false);
  expect(
    createMcpTokenSchema.parse({
      ...base,
      agentScope: 'selected',
      allowedAgentIds: [lead, lead.toUpperCase(), critic],
      agent: { id: critic.toUpperCase() },
    }).allowedAgentIds,
  ).toEqual([lead, critic]);
  // A selected token lists its agents, keeps its default among them, by id.
  expect(valid(createMcpTokenSchema, { ...base, agentScope: 'selected' })).toBe(false);
  expect(
    valid(createMcpTokenSchema, { ...base, agentScope: 'selected', allowedAgentIds: [] }),
  ).toBe(false);
  expect(
    valid(createMcpTokenSchema, {
      ...base,
      agentScope: 'selected',
      allowedAgentIds: [lead],
      agent: { id: critic },
    }),
  ).toBe(false);
  expect(
    valid(createMcpTokenSchema, {
      ...base,
      agentScope: 'selected',
      allowedAgentIds: [lead],
      agent: { name: 'Lead' },
    }),
  ).toBe(false);
  // Only a selected token lists agents; an `all` token may have no default, or any.
  expect(valid(createMcpTokenSchema, { ...base, agentScope: 'all', allowedAgentIds: [lead] })).toBe(
    false,
  );
  expect(valid(createMcpTokenSchema, { ...base, agentScope: 'all', agent: null })).toBe(true);
  expect(valid(createMcpTokenSchema, { ...base, agentScope: 'all', agent: { name: 'New' } })).toBe(
    true,
  );
});

test('changes a name, or a whole grant, or both', () => {
  expect(valid(updateMcpTokenSchema, { name: 'Renamed' })).toBe(true);
  expect(valid(updateMcpTokenSchema, {})).toBe(false);
  expect(valid(updateMcpTokenSchema, { allowedAgentIds: [lead] })).toBe(false);
  expect(valid(updateMcpTokenSchema, { agent: null })).toBe(false);
  expect(valid(updateMcpTokenSchema, { agentScope: 'all' })).toBe(true);
  expect(
    valid(updateMcpTokenSchema, {
      name: 'Renamed',
      agentScope: 'selected',
      allowedAgentIds: [lead],
      agent: { id: lead },
    }),
  ).toBe(true);
  expect(valid(updateOauthGrantSchema, { agentScope: 'all' })).toBe(true);
  expect(valid(updateOauthGrantSchema, { name: 'Renamed' })).toBe(false);
});

test('reads a list from a server without shared tokens', () => {
  expect(
    mcpTokensResponseSchema.parse({ tokens: [], workspaces: [], canRename: true }).agentGrants,
  ).toEqual([]);
});

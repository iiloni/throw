import { expect, test, vi } from 'vitest';
import { actAs, credentialOf, type SharedCredential, type TokenAgent } from './mcpCredential';

const noteUse = vi.hoisted(() =>
  vi.fn(() => ({ set: () => ({ where: () => ({ catch: () => undefined }) }) })),
);
vi.mock('../db/client', () => ({ db: { update: noteUse } }));

const credential: SharedCredential = {
  tokenId: '0199a0a0-0000-7000-8000-0000000000t1',
  userId: 'owner',
  workspaceId: 'workspace',
  viaTokenName: 'Harness',
  agentScope: 'selected',
  defaultAgentId: null,
};
const agent = (id: string, name: string, extra: Partial<TokenAgent> = {}): TokenAgent => ({
  id: `0199a0a0-0000-7000-8000-0000000000${id}`,
  name,
  subtitle: null,
  color: null,
  icon: null,
  instructions: null,
  paused: false,
  access: 'full',
  projectScope: 'all',
  projectIds: null,
  ...extra,
});
const orchestrator = agent('a1', 'Orchestrator');
const reviewer = agent('a2', 'Reviewer', {
  access: 'read_comment',
  projectScope: 'selected',
  projectIds: ['project'],
});
const roster = [orchestrator, reviewer];

test('acts as the agent a call names, by id or by name in any case', () => {
  for (const named of [
    'Reviewer',
    'reviewer',
    '  REVIEWER ',
    reviewer.id,
    reviewer.id.toUpperCase(),
  ])
    expect(actAs(credential, roster, named)).toEqual({
      tokenId: credential.tokenId,
      userId: 'owner',
      workspaceId: 'workspace',
      viaTokenName: 'Harness',
      viaAgentId: reviewer.id,
      agentName: 'Reviewer',
      access: 'read_comment',
      projectIds: ['project'],
      sharedToken: true,
    });
});

test('asks for asAgent without a default, naming the agents it can act as', () => {
  const refused = actAs(credential, roster, undefined);
  expect(refused).toEqual({ refusal: expect.stringContaining('pass asAgent') });
  expect(refused).toEqual({
    refusal: expect.stringContaining('can act as: “Orchestrator”, “Reviewer”. list_agents'),
  });
  // With a default, a call that names none acts as it.
  const withDefault = { ...credential, defaultAgentId: orchestrator.id };
  expect(actAs(withDefault, roster, undefined)).toMatchObject({ viaAgentId: orchestrator.id });
  // A default no longer among the token's agents is no default.
  expect(actAs({ ...credential, defaultAgentId: 'gone' }, roster, undefined)).toHaveProperty(
    'refusal',
  );
});

test('refuses an agent the token cannot act as, a paused one, or an ambiguous name', () => {
  expect(actAs(credential, roster, 'Builder')).toEqual({
    refusal: expect.stringContaining('cannot act as “Builder”'),
  });
  expect(actAs(credential, [], 'Builder')).toEqual({
    refusal: expect.stringContaining('can act as: none.'),
  });
  const paused = [orchestrator, { ...reviewer, paused: true }];
  expect(actAs(credential, paused, 'Reviewer')).toEqual({
    refusal: expect.stringContaining('“Reviewer” is paused'),
  });
  expect(actAs(credential, paused, 'Orchestrator')).toHaveProperty('viaAgentId', orchestrator.id);
  // Names are unique per owner as written; an exact one wins over a case-folded one.
  const cased = [agent('b1', 'Bob'), agent('b2', 'bob')];
  expect(actAs(credential, cased, 'bob')).toHaveProperty('agentName', 'bob');
  expect(actAs(credential, cased, 'BOB')).toEqual({
    refusal: expect.stringContaining('Pass the id'),
  });
});

test('reads a shared token without its agent, and a pinned one as before', () => {
  const row = {
    tokenId: credential.tokenId,
    userId: 'owner',
    workspaceId: 'workspace',
    viaTokenName: 'Harness',
    viaAgentId: null,
    agentScope: 'all' as const,
    agentName: null,
    paused: null,
    access: null,
    projectScope: null,
    scopedProjectIds: [],
    lastUsedAt: new Date(),
  };
  expect(credentialOf(row)).toEqual({ ...credential, agentScope: 'all' });
  // A paused default refuses only the calls that act as it, not the connection.
  expect(
    credentialOf({
      ...row,
      viaAgentId: orchestrator.id,
      agentName: 'Orchestrator',
      paused: true,
      access: 'full',
      projectScope: 'all',
    }),
  ).toEqual({ ...credential, agentScope: 'all', defaultAgentId: orchestrator.id });
  const pinned = {
    ...row,
    agentScope: 'pinned' as const,
    viaAgentId: reviewer.id,
    agentName: 'Reviewer',
    paused: false,
    access: 'read_comment' as const,
    projectScope: 'selected' as const,
    scopedProjectIds: ['project'],
  };
  expect(credentialOf(pinned)).toEqual({
    tokenId: credential.tokenId,
    userId: 'owner',
    workspaceId: 'workspace',
    viaTokenName: 'Harness',
    viaAgentId: reviewer.id,
    agentName: 'Reviewer',
    access: 'read_comment',
    projectIds: ['project'],
  });
  expect(credentialOf({ ...pinned, paused: true })).toEqual({
    paused: 'Reviewer',
    tokenId: credential.tokenId,
  });
});

test('notes a use at most once a minute, refused or not', () => {
  const row = {
    tokenId: credential.tokenId,
    userId: 'owner',
    workspaceId: 'workspace',
    viaTokenName: 'Harness',
    viaAgentId: reviewer.id,
    agentScope: 'pinned' as const,
    agentName: 'Reviewer',
    paused: true,
    access: 'read_comment' as const,
    projectScope: 'all' as const,
    scopedProjectIds: [],
    lastUsedAt: new Date(),
  };
  noteUse.mockClear();
  // A paused agent's client still calling shows in Settings.
  expect(credentialOf({ ...row, lastUsedAt: new Date(0) })).toHaveProperty('paused', 'Reviewer');
  expect(noteUse).toHaveBeenCalledTimes(1);
  credentialOf({ ...row, lastUsedAt: null });
  expect(noteUse).toHaveBeenCalledTimes(2);
  credentialOf(row);
  credentialOf({ ...row, agentScope: 'all' });
  expect(noteUse).toHaveBeenCalledTimes(2);
  credentialOf({ ...row, agentScope: 'all', lastUsedAt: new Date(0) });
  expect(noteUse).toHaveBeenCalledTimes(3);
});

import { fireEvent, render, screen } from '@testing-library/react';
import { type AgentGrant, type AgentOption, createMcpTokenSchema } from '@throw/shared';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  AgentScopePicker,
  type GrantPick,
  grantFieldsOf,
  grantOfFields,
  grantPickOf,
  grantSummary,
  initialGrantPick,
} from './AgentScopePicker';

vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));

const workspaceId = '0199a0a0-0000-7000-8000-000000000001';
const option = (n: number, name: string): AgentOption => ({
  id: `0199a0a0-0000-7000-8000-0000000000a${n}`,
  workspaceId,
  name,
  subtitle: null,
  color: null,
  icon: null,
  paused: false,
  tokenIds: [],
});
const reviewer = option(1, 'Reviewer');
const builder = option(2, 'Builder');
const tokenId = '0199a0a0-0000-7000-8000-000000000002';
const grant = (fields: Partial<AgentGrant>): AgentGrant => ({
  tokenId,
  agentScope: 'pinned',
  agentId: reviewer.id,
  allowedAgentIds: [],
  ...fields,
});

describe('grantFieldsOf', () => {
  it('sends a pinned agent alone to a server without shared tokens', () => {
    const pick = { ...initialGrantPick(), scope: 'all' as const };
    expect(grantFieldsOf(pick, 'Laptop', false)).toEqual({ agent: { name: 'Laptop' } });
  });

  it('sends every scope as the server checks it', () => {
    const selected: GrantPick = {
      ...initialGrantPick(),
      scope: 'selected',
      allowed: [reviewer.id, builder.id],
      defaultId: builder.id,
    };
    for (const pick of [
      initialGrantPick(),
      selected,
      { ...selected, scope: 'all' as const, defaultId: null },
    ]) {
      const fields = grantFieldsOf(pick, 'Harness', true);
      expect(
        createMcpTokenSchema.safeParse({ workspaceId, name: 'Harness', ...fields }).success,
      ).toBe(true);
    }
    expect(grantFieldsOf(selected, 'Harness', true)).toEqual({
      agentScope: 'selected',
      allowedAgentIds: [reviewer.id, builder.id],
      agent: { id: builder.id },
    });
  });

  it('round-trips a grant the server listed', () => {
    for (const listed of [
      grant({}),
      grant({ agentScope: 'selected', allowedAgentIds: [reviewer.id], agentId: null }),
      grant({ agentScope: 'all', agentId: builder.id }),
    ])
      expect(grantOfFields(tokenId, grantFieldsOf(grantPickOf(listed), 'Harness', true))).toEqual(
        listed,
      );
  });
});

describe('grantSummary', () => {
  it('names the agent, or the shared agents and default', () => {
    const agents = [reviewer, builder];
    expect(grantSummary(grant({}), agents)).toBe('Reviewer');
    expect(
      grantSummary(
        grant({ agentScope: 'selected', allowedAgentIds: [reviewer.id], agentId: null }),
        agents,
      ),
    ).toBe('1 agent · asAgent required');
    expect(grantSummary(grant({ agentScope: 'all', agentId: builder.id }), agents)).toBe(
      'All agents · Default: Builder',
    );
  });
});

function Harness({ multi, agents }: { multi: boolean; agents: AgentOption[] }) {
  const [pick, setPick] = useState(initialGrantPick);
  return (
    <AgentScopePicker
      agents={agents}
      tokenName="Harness"
      value={pick}
      onChange={setPick}
      multi={multi}
    />
  );
}

describe('AgentScopePicker', () => {
  it('is the plain agent picker without agents to share among', () => {
    render(<Harness multi agents={[]} />);
    expect(screen.queryByRole('group', { name: 'Which agents it acts as' })).toBeNull();
    expect(screen.getByLabelText('Agent')).toBeInTheDocument();
  });

  it('switches between one agent and shared scopes', () => {
    render(<Harness multi agents={[reviewer, builder]} />);
    expect(screen.queryByText(/Use separate tokens for strict isolation/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All agents' }));
    expect(screen.queryByLabelText('Agent')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByLabelText('Default agent')).toHaveValue('');
    expect(screen.getByText(/Use separate tokens for strict isolation/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Selected' }));
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });
});

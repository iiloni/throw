import { fireEvent, render, screen } from '@testing-library/react';
import type { AgentOption } from '@throw/shared';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import {
  type AgentPick,
  AgentPicker,
  agentChoiceOf,
  initialAgentPick,
  NEW_AGENT,
} from './AgentPicker';

const workspaceId = '0199a0a0-0000-7000-8000-000000000001';
const option = (id: string, name: string, extra: Partial<AgentOption> = {}): AgentOption => ({
  id,
  workspaceId,
  name,
  subtitle: null,
  color: null,
  icon: null,
  paused: false,
  tokenIds: [],
  ...extra,
});
const reviewer = option('0199a0a0-0000-7000-8000-0000000000a1', 'Reviewer', {
  subtitle: 'Reviews PRs',
});
const nightly = option('0199a0a0-0000-7000-8000-0000000000a2', 'Nightly', { paused: true });

function Harness({ tokenName }: { tokenName: string }) {
  const [pick, setPick] = useState<AgentPick>(initialAgentPick);
  return (
    <>
      <AgentPicker
        agents={[reviewer, nightly]}
        tokenName={tokenName}
        value={pick}
        onChange={setPick}
      />
      <output>{JSON.stringify(agentChoiceOf(pick, tokenName))}</output>
    </>
  );
}

describe('agentChoiceOf', () => {
  it('sends the chosen agent, the typed name, or the token’s own', () => {
    expect(agentChoiceOf({ choice: reviewer.id, name: 'x' }, 'Laptop')).toEqual({
      id: reviewer.id,
    });
    expect(agentChoiceOf({ choice: NEW_AGENT, name: ' Designer ' }, 'Laptop')).toEqual({
      name: 'Designer',
    });
    expect(agentChoiceOf({ choice: NEW_AGENT, name: '' }, ' Laptop ')).toEqual({ name: 'Laptop' });
  });
});

describe('AgentPicker', () => {
  it('starts on a new agent named like the token, and says when that joins an existing one', () => {
    const { rerender } = render(<Harness tokenName="Laptop" />);
    expect(screen.getByText('Comments and mentions will name it “Laptop”.')).toBeInTheDocument();
    rerender(<Harness tokenName="Reviewer" />);
    expect(screen.getByText('Joins your agent “Reviewer”.')).toBeInTheDocument();
  });

  it('shows a chosen agent’s role, and warns that a paused one is refused', () => {
    render(<Harness tokenName="Laptop" />);
    const select = screen.getByLabelText('Agent');
    expect(screen.getByRole('option', { name: 'Nightly (paused)' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: reviewer.id } });
    expect(screen.getByText('Reviews PRs')).toBeInTheDocument();
    expect(screen.queryByLabelText('New agent’s name')).toBeNull();
    expect(screen.getByRole('status', { hidden: true }).textContent).toBe(
      JSON.stringify({ id: reviewer.id }),
    );
    fireEvent.change(select, { target: { value: nightly.id } });
    expect(screen.getByText(/“Nightly” is paused/)).toBeInTheDocument();
  });

  it('names a new agent apart from the token', () => {
    render(<Harness tokenName="Laptop" />);
    fireEvent.change(screen.getByLabelText('New agent’s name'), { target: { value: 'Designer' } });
    expect(screen.getByRole('status', { hidden: true }).textContent).toBe(
      JSON.stringify({ name: 'Designer' }),
    );
  });
});

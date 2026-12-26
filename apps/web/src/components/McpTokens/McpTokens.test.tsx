import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { McpToken, McpTokensResponse } from '@throw/shared';
import { beforeEach, expect, test, vi } from 'vitest';
import { McpSettingsContext } from '@/lib/mcpSettings';

const api = vi.hoisted(() => ({ updateMcpToken: vi.fn(), createMcpToken: vi.fn() }));
const support = vi.hoisted(() => ({ multi: false, ensure: vi.fn() }));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));
vi.mock('@/lib/compatibility', () => ({
  useMcpInstructionWritesSupport: () => true,
  useMcpSettingWritesSupport: () => true,
  useMultiAgentTokensSupport: () => support.multi,
  ensureMultiAgentTokensSupport: support.ensure,
  heedingRetryAfter: (fetchShape: typeof fetch) => fetchShape,
  onServerBack: () => () => {},
  CompatibilityError: class extends Error {
    constructor(readonly issue: string) {
      super();
    }
  },
}));
vi.mock('@/lib/api', () => ({
  api,
  ApiError: class extends Error {
    constructor(readonly status: number) {
      super();
    }
  },
}));

import { ApiError } from '@/lib/api';
import { CompatibilityError } from '@/lib/compatibility';
import { McpTokens } from './McpTokens';

const workspaceId = '0199a0a0-0000-7000-8000-000000000001';
const token: McpToken = {
  id: '0199a0a0-0000-7000-8000-000000000002',
  name: 'Code agent',
  workspaceId,
  createdAt: '2026-11-01T12:00:00.000Z',
};
const handlers = {
  retry: vi.fn(),
  refresh: vi.fn(),
  added: vi.fn(),
  regranted: vi.fn(),
  renamed: vi.fn(),
  removed: vi.fn(),
};

function show(inventory: Partial<McpTokensResponse> = {}) {
  return render(
    <McpSettingsContext
      value={{
        state: {
          status: 'ready',
          inventory: {
            tokens: [token],
            workspaces: [{ id: workspaceId, name: 'Studio' }],
            canRename: true,
            agentGrants: [],
            ...inventory,
          },
        },
        ...handlers,
      }}
    >
      <McpTokens />
    </McpSettingsContext>,
  );
}

async function openRename() {
  fireEvent.click(screen.getByRole('button', { name: 'Rename Code agent' }));
  const dialog = await screen.findByRole('dialog', { name: 'Rename MCP token' });
  const field = within(dialog).getByLabelText('Token name');
  await waitFor(() => expect(field).toHaveFocus());
  return { dialog, field };
}

beforeEach(() => {
  api.updateMcpToken.mockReset();
  api.createMcpToken.mockReset();
  support.multi = false;
  support.ensure.mockReset().mockResolvedValue(undefined);
  for (const handler of Object.values(handlers)) handler.mockReset();
});

test('shows the server requirement without offering token actions on an older server', () => {
  render(
    <McpSettingsContext value={{ state: { status: 'unavailable' }, ...handlers }}>
      <McpTokens />
    </McpSettingsContext>,
  );
  expect(screen.getByText('MCP tokens require a newer Throw server')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create token' })).not.toBeInTheDocument();
});

test('offers Rename only where the server renames tokens', () => {
  const { unmount } = show({ canRename: false });
  expect(screen.getByRole('button', { name: 'Revoke Code agent' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Rename Code agent' })).not.toBeInTheDocument();
  unmount();
  show();
  expect(screen.getByRole('button', { name: 'Rename Code agent' })).toBeInTheDocument();
});

test('renames a token from a form that starts with its name selected', async () => {
  let resolve: (value: McpToken) => void = () => {};
  api.updateMcpToken.mockReturnValue(new Promise<McpToken>((done) => (resolve = done)));
  show();
  const { dialog, field } = await openRename();
  expect(field).toHaveValue('Code agent');
  expect((field as HTMLInputElement).selectionStart).toBe(0);
  expect((field as HTMLInputElement).selectionEnd).toBe('Code agent'.length);

  fireEvent.change(field, { target: { value: '  Review agent  ' } });
  fireEvent.submit(field.closest('form')!);
  expect(api.updateMcpToken).toHaveBeenCalledWith(token.id, { name: 'Review agent' });
  expect(within(dialog).getByRole('button', { name: 'Renaming…' })).toBeDisabled();
  expect(field).toBeDisabled();

  await act(async () => resolve({ ...token, name: 'Review agent' }));
  expect(handlers.renamed).toHaveBeenCalledWith({ ...token, name: 'Review agent' });
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Rename MCP token' })).not.toBeInTheDocument(),
  );
});

test('closes on Escape or an unchanged name without a request', async () => {
  show();
  const first = await openRename();
  fireEvent.keyDown(first.field, { key: 'Escape' });
  await waitFor(() => expect(first.dialog).not.toBeInTheDocument());

  const second = await openRename();
  fireEvent.change(second.field, { target: { value: ' Code agent ' } });
  fireEvent.submit(second.field.closest('form')!);
  await waitFor(() => expect(second.dialog).not.toBeInTheDocument());
  expect(api.updateMcpToken).not.toHaveBeenCalled();
});

test('explains a name the server would refuse without sending it', async () => {
  show();
  const { dialog, field } = await openRename();
  fireEvent.change(field, { target: { value: '   ' } });
  expect(within(dialog).getByRole('button', { name: 'Rename token' })).toBeDisabled();
  fireEvent.change(field, { target: { value: 'Tab\tname' } });
  fireEvent.submit(field.closest('form')!);
  expect(within(dialog).getByRole('alert')).toHaveTextContent(
    'Enter a name of up to 80 characters.',
  );
  expect(field).toHaveAttribute('aria-invalid', 'true');
  expect(api.updateMcpToken).not.toHaveBeenCalled();
});

test('keeps the form open to try again after a failure, and drops a revoked token', async () => {
  api.updateMcpToken.mockRejectedValueOnce(new Error('offline'));
  show();
  const { dialog, field } = await openRename();
  fireEvent.change(field, { target: { value: 'Review agent' } });
  fireEvent.submit(field.closest('form')!);
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Could not rename the token. Check your connection and try again.',
  );
  expect(field).toBeEnabled();
  expect(handlers.renamed).not.toHaveBeenCalled();

  api.updateMcpToken.mockRejectedValueOnce(new ApiError(404, 'Token not found'));
  fireEvent.submit(field.closest('form')!);
  expect(await within(dialog).findByText('This token has been revoked.')).toBeVisible();
  expect(handlers.removed).toHaveBeenCalledWith(token.id);
  expect(field).toBeDisabled();
  expect(within(dialog).getByRole('button', { name: 'Rename token' })).toBeDisabled();
});

const agent = (id: string, name: string, tokenIds: string[] = []) => ({
  id,
  workspaceId,
  name,
  subtitle: null,
  color: null,
  icon: null,
  paused: false,
  tokenIds,
});

test('names the agent each token acts as, where the server names agents apart', () => {
  show({ agents: [agent('0199a0a0-0000-7000-8000-0000000000a1', 'Reviewer', [token.id])] });
  expect(screen.getByText('Studio · as Reviewer')).toBeInTheDocument();
});

test('creates a token for a chosen agent, or a new one named like the token', async () => {
  const reviewer = agent('0199a0a0-0000-7000-8000-0000000000a1', 'Reviewer');
  api.createMcpToken.mockResolvedValue({ token: 'throw_mcp_secret', metadata: token });
  show({ agents: [reviewer] });
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create MCP token' });
  fireEvent.change(within(dialog).getByLabelText(/Token name/), {
    target: { value: 'T3 Code laptop' },
  });
  // A new agent by default, named like the token.
  expect(
    within(dialog).getByText('Comments and mentions will name it “T3 Code laptop”.'),
  ).toBeInTheDocument();
  fireEvent.change(within(dialog).getByLabelText('Agent'), { target: { value: reviewer.id } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
  await waitFor(() =>
    expect(api.createMcpToken).toHaveBeenCalledWith({
      workspaceId,
      name: 'T3 Code laptop',
      agent: { id: reviewer.id },
    }),
  );
});

test('sends no agent to a server that does not name them apart', async () => {
  api.createMcpToken.mockResolvedValue({ token: 'throw_mcp_secret', metadata: token });
  show();
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create MCP token' });
  expect(within(dialog).queryByLabelText('Agent')).toBeNull();
  fireEvent.change(within(dialog).getByLabelText(/Token name/), { target: { value: 'Laptop' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
  await waitFor(() =>
    expect(api.createMcpToken).toHaveBeenCalledWith({ workspaceId, name: 'Laptop' }),
  );
});

test('creates a token with a new agent named like it, and takes the agents the server answers with', async () => {
  const reviewer = agent('0199a0a0-0000-7000-8000-0000000000a1', 'Reviewer');
  const laptop = { ...token, id: '0199a0a0-0000-7000-8000-000000000003', name: 'T3 Code laptop' };
  const agents = [
    reviewer,
    agent('0199a0a0-0000-7000-8000-0000000000a2', 'T3 Code laptop', [laptop.id]),
  ];
  api.createMcpToken.mockResolvedValue({ token: 'throw_mcp_secret', metadata: laptop, agents });
  show({ agents: [reviewer] });
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create MCP token' });
  fireEvent.change(within(dialog).getByLabelText(/Token name/), {
    target: { value: 'T3 Code laptop' },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
  await waitFor(() =>
    expect(api.createMcpToken).toHaveBeenCalledWith({
      workspaceId,
      name: 'T3 Code laptop',
      agent: { name: 'T3 Code laptop' },
    }),
  );
  await waitFor(() => expect(handlers.added).toHaveBeenCalledWith(laptop, agents, undefined));
});

const reviewerId = '0199a0a0-0000-7000-8000-0000000000a1';
const orchestratorId = '0199a0a0-0000-7000-8000-0000000000a2';
const builderId = '0199a0a0-0000-7000-8000-0000000000a3';
const team = [
  agent(reviewerId, 'Reviewer'),
  agent(orchestratorId, 'Orchestrator'),
  agent(builderId, 'Builder'),
];

async function openCreate(name = 'Harness') {
  fireEvent.click(screen.getByRole('button', { name: 'Create token' }));
  const dialog = await screen.findByRole('dialog', { name: 'Create MCP token' });
  fireEvent.change(within(dialog).getByLabelText(/Token name/), { target: { value: name } });
  return dialog;
}

test('offers no sharing among agents on a server without it', async () => {
  show({ agents: team });
  const dialog = await openCreate();
  expect(within(dialog).queryByRole('group', { name: 'Which agents it acts as' })).toBeNull();
  expect(within(dialog).getByLabelText('Agent')).toBeInTheDocument();
});

test('creates a token shared by chosen agents, with a default among them', async () => {
  support.multi = true;
  const grant = {
    tokenId: token.id,
    agentScope: 'selected' as const,
    agentId: orchestratorId,
    allowedAgentIds: [reviewerId, orchestratorId],
  };
  api.createMcpToken.mockResolvedValue({ token: 'secret', metadata: token, agentGrant: grant });
  show({ agents: team });
  const dialog = await openCreate();
  expect(within(dialog).getByRole('button', { name: 'One agent' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  fireEvent.click(within(dialog).getByRole('button', { name: 'Selected' }));
  // Strict isolation is one agent's; a shared credential says what it trades.
  expect(within(dialog).getByText(/give each agent its own token/)).toBeInTheDocument();
  const create = within(dialog).getByRole('button', { name: 'Create token' });
  expect(create).toBeDisabled();
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Reviewer/ }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Orchestrator/ }));
  const fallback = within(dialog).getByLabelText('Default agent');
  // Only the chosen agents can be its default.
  expect(
    within(fallback)
      .getAllByRole('option')
      .map((option) => option.textContent),
  ).toEqual(['None — require asAgent', 'Reviewer', 'Orchestrator']);
  expect(
    within(dialog).getByText('Every call must name its agent with asAgent.'),
  ).toBeInTheDocument();
  fireEvent.change(fallback, { target: { value: orchestratorId } });
  fireEvent.click(create);
  await waitFor(() =>
    expect(api.createMcpToken).toHaveBeenCalledWith({
      workspaceId,
      name: 'Harness',
      agentScope: 'selected',
      allowedAgentIds: [reviewerId, orchestratorId],
      agent: { id: orchestratorId },
    }),
  );
  await waitFor(() => expect(handlers.added).toHaveBeenCalledWith(token, undefined, grant));
});

test('drops a default whose agent is unticked', async () => {
  support.multi = true;
  show({ agents: team });
  const dialog = await openCreate();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Selected' }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Builder/ }));
  fireEvent.change(within(dialog).getByLabelText('Default agent'), {
    target: { value: builderId },
  });
  expect(
    within(dialog).getByText('A call that names no agent acts as “Builder”.'),
  ).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Builder/ }));
  expect(within(dialog).getByLabelText('Default agent')).toHaveValue('');
});

test('creates a token for all agents that requires asAgent', async () => {
  support.multi = true;
  api.createMcpToken.mockResolvedValue({ token: 'secret', metadata: token });
  show({ agents: team });
  const dialog = await openCreate();
  fireEvent.click(within(dialog).getByRole('button', { name: 'All agents' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
  await waitFor(() =>
    expect(api.createMcpToken).toHaveBeenCalledWith({
      workspaceId,
      name: 'Harness',
      agentScope: 'all',
      agent: null,
    }),
  );
});

test('summarizes each token’s agents in a badge', () => {
  const second = { ...token, id: '0199a0a0-0000-7000-8000-000000000004', name: 'Harness' };
  const third = { ...token, id: '0199a0a0-0000-7000-8000-000000000005', name: 'Fleet' };
  show({
    tokens: [token, second, third],
    agents: team,
    agentGrants: [
      { tokenId: token.id, agentScope: 'pinned', agentId: reviewerId, allowedAgentIds: [] },
      {
        tokenId: second.id,
        agentScope: 'selected',
        agentId: orchestratorId,
        allowedAgentIds: [reviewerId, orchestratorId, builderId],
      },
      { tokenId: third.id, agentScope: 'all', agentId: null, allowedAgentIds: [] },
    ],
  });
  expect(screen.getByText('Reviewer')).toBeInTheDocument();
  expect(screen.getByText('Default: Orchestrator').parentElement).toHaveTextContent(
    '3 agents · Default: Orchestrator',
  );
  expect(screen.getByText('asAgent required').parentElement).toHaveTextContent(
    'All agents · asAgent required',
  );
  // Only a server that shares tokens changes them in place.
  expect(screen.queryByRole('button', { name: /^Change agents for/ })).toBeNull();
});

test('changes a token’s agents in place, without revoking it', async () => {
  support.multi = true;
  api.updateMcpToken.mockResolvedValue(token);
  show({
    agents: team,
    agentGrants: [
      { tokenId: token.id, agentScope: 'pinned', agentId: reviewerId, allowedAgentIds: [] },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: /^Change agents for Code agent/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Agents for Code agent' });
  expect(within(dialog).getByLabelText('Agent')).toHaveValue(reviewerId);
  // Saving what it already acts as sends nothing.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  expect(api.updateMcpToken).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: /^Change agents for Code agent/ }));
  const again = await screen.findByRole('dialog', { name: 'Agents for Code agent' });
  fireEvent.click(within(again).getByRole('button', { name: 'All agents' }));
  fireEvent.change(within(again).getByLabelText('Default agent'), {
    target: { value: builderId },
  });
  fireEvent.click(within(again).getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateMcpToken).toHaveBeenCalledWith(token.id, {
      agentScope: 'all',
      agent: { id: builderId },
    }),
  );
  expect(support.ensure).toHaveBeenCalledWith(true);
  await waitFor(() =>
    expect(handlers.regranted).toHaveBeenCalledWith({
      tokenId: token.id,
      agentScope: 'all',
      agentId: builderId,
      allowedAgentIds: [],
    }),
  );
});

test('keeps the change open when an agent has gone, and drops a revoked token', async () => {
  support.multi = true;
  show({
    agents: team,
    agentGrants: [{ tokenId: token.id, agentScope: 'all', agentId: null, allowedAgentIds: [] }],
  });
  fireEvent.click(screen.getByRole('button', { name: /^Change agents for Code agent/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Agents for Code agent' });
  fireEvent.change(within(dialog).getByLabelText('Default agent'), {
    target: { value: reviewerId },
  });
  api.updateMcpToken.mockRejectedValueOnce(new ApiError(422, ''));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'One of those agents is no longer available. Choose again.',
  );
  api.updateMcpToken.mockRejectedValueOnce(new ApiError(404, ''));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByText('This token has been revoked.')).toBeVisible();
  expect(handlers.removed).toHaveBeenCalledWith(token.id);
  expect(handlers.regranted).not.toHaveBeenCalled();
});

test('asks the server afresh before sharing a token, and says when it is too old', async () => {
  support.multi = true;
  support.ensure.mockRejectedValueOnce(new CompatibilityError('server-too-old'));
  show({ agents: team });
  const dialog = await openCreate();
  fireEvent.click(within(dialog).getByRole('button', { name: 'All agents' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create token' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Sharing among agents needs a newer Throw server.',
  );
  expect(support.ensure).toHaveBeenCalledWith(true);
  expect(api.createMcpToken).not.toHaveBeenCalled();
});

test('keeps a change open to retry when the server is too old to share tokens', async () => {
  support.multi = true;
  api.updateMcpToken.mockResolvedValue(token);
  show({
    agents: team,
    agentGrants: [
      { tokenId: token.id, agentScope: 'pinned', agentId: reviewerId, allowedAgentIds: [] },
    ],
  });
  fireEvent.click(screen.getByRole('button', { name: /^Change agents for Code agent/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Agents for Code agent' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'All agents' }));
  support.ensure.mockRejectedValueOnce(new CompatibilityError('server-too-old'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Sharing among agents needs a newer Throw server.',
  );
  expect(api.updateMcpToken).not.toHaveBeenCalled();
  const save = within(dialog).getByRole('button', { name: 'Save' });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.updateMcpToken).toHaveBeenCalledWith(token.id, { agentScope: 'all', agent: null }),
  );
});

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { McpToken, McpTokensResponse } from '@throw/shared';
import { beforeEach, expect, test, vi } from 'vitest';
import { McpSettingsContext } from '@/lib/mcpSettings';

const api = vi.hoisted(() => ({ renameMcpToken: vi.fn(), createMcpToken: vi.fn() }));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
vi.mock('@/lib/api', () => ({
  api,
  ApiError: class extends Error {
    constructor(readonly status: number) {
      super();
    }
  },
}));

import { ApiError } from '@/lib/api';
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
  api.renameMcpToken.mockReset();
  api.createMcpToken.mockReset();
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
  api.renameMcpToken.mockReturnValue(new Promise<McpToken>((done) => (resolve = done)));
  show();
  const { dialog, field } = await openRename();
  expect(field).toHaveValue('Code agent');
  expect((field as HTMLInputElement).selectionStart).toBe(0);
  expect((field as HTMLInputElement).selectionEnd).toBe('Code agent'.length);

  fireEvent.change(field, { target: { value: '  Review agent  ' } });
  fireEvent.submit(field.closest('form')!);
  expect(api.renameMcpToken).toHaveBeenCalledWith(token.id, { name: 'Review agent' });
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
  expect(api.renameMcpToken).not.toHaveBeenCalled();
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
  expect(api.renameMcpToken).not.toHaveBeenCalled();
});

test('keeps the form open to try again after a failure, and drops a revoked token', async () => {
  api.renameMcpToken.mockRejectedValueOnce(new Error('offline'));
  show();
  const { dialog, field } = await openRename();
  fireEvent.change(field, { target: { value: 'Review agent' } });
  fireEvent.submit(field.closest('form')!);
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Could not rename the token. Check your connection and try again.',
  );
  expect(field).toBeEnabled();
  expect(handlers.renamed).not.toHaveBeenCalled();

  api.renameMcpToken.mockRejectedValueOnce(new ApiError(404, 'Token not found'));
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
  await waitFor(() => expect(handlers.added).toHaveBeenCalledWith(laptop, agents));
});

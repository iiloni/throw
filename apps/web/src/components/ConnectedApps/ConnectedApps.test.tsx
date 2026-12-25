import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AgentOption, OauthGrant } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { McpSettingsContext } from '@/lib/mcpSettings';

const api = vi.hoisted(() => ({
  oauthGrants: vi.fn(),
  revokeOauthGrant: vi.fn(),
  updateOauthGrant: vi.fn(),
}));
const support = vi.hoisted(() => ({ multi: false, ensure: vi.fn() }));
const refreshMentionables = vi.hoisted(() => vi.fn());
vi.mock('@/lib/mentionables', () => ({ refreshMentionables }));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));
vi.mock('@/lib/compatibility', () => ({
  useMcpInstructionWritesSupport: () => true,
  useMcpSettingWritesSupport: () => true,
  useMultiAgentTokensSupport: () => support.multi,
  ensureMultiAgentTokensSupport: support.ensure,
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
import { ConnectedApps } from './ConnectedApps';

const workspaceId = '0199a0a0-0000-7000-8000-000000000001';
const grant: OauthGrant = {
  id: '0199a0a0-0000-7000-8000-000000000002',
  name: 'Claude on my laptop',
  workspaceId,
  clientId: 'https://claude.ai/oauth/client.json',
  clientName: 'Claude',
  createdAt: '2026-11-01T12:00:00.000Z',
  lastChangeAt: null,
  expiresAt: '2026-12-01T12:00:00.000Z',
};

const refresh = vi.fn();

function show(workspaces = [{ id: workspaceId, name: 'Studio' }], agents?: AgentOption[]) {
  return render(
    <McpSettingsContext
      value={{
        state: {
          status: 'ready',
          inventory: { tokens: [], workspaces, canRename: true, agentGrants: [], agents },
        },
        retry: vi.fn(),
        refresh,
        added: vi.fn(),
        regranted: vi.fn(),
        renamed: vi.fn(),
        removed: vi.fn(),
      }}
    >
      <ConnectedApps />
    </McpSettingsContext>,
  );
}

beforeEach(() => {
  api.oauthGrants.mockReset().mockResolvedValue({ grants: [grant] });
  api.revokeOauthGrant.mockReset().mockResolvedValue(undefined);
  api.updateOauthGrant.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
  support.multi = false;
  support.ensure.mockReset().mockResolvedValue(undefined);
  refresh.mockReset();
  refreshMentionables.mockReset();
});

it('names the app, its domain and its workspace', async () => {
  show();
  expect(await screen.findByText('Claude · claude.ai · Studio')).toBeInTheDocument();
  expect(screen.getByText('No changes yet')).toBeInTheDocument();
  expect(screen.getByText(/^Signed in until /)).toBeInTheDocument();
});

it('says when access or the sign-in has ended, and nothing an older server did not send', async () => {
  const { lastChangeAt: _change, expiresAt: _expires, ...older } = grant;
  api.oauthGrants.mockResolvedValue({
    grants: [
      { ...grant, clientId: 'registered', expiresAt: null },
      { ...older, id: workspaceId, name: 'Older' },
    ],
  });
  show([]);
  expect(await screen.findByText('Claude · unverified · Workspace access ended')).toBeVisible();
  expect(screen.getAllByText(/^Sign-in ended/)).toHaveLength(1);
  expect(screen.getAllByText('No changes yet')).toHaveLength(1);
});

it('is left out on a server without OAuth', async () => {
  api.oauthGrants.mockRejectedValue(new ApiError(404, ''));
  show();
  await waitFor(() => expect(screen.queryByText('Connected apps')).not.toBeInTheDocument());
});

it('offers another try when the list cannot be read', async () => {
  api.oauthGrants.mockRejectedValueOnce(new Error('offline'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('Claude on my laptop')).toBeInTheDocument();
});

it('keeps an app whose revocation failed', async () => {
  api.revokeOauthGrant.mockRejectedValueOnce(new Error('offline'));
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke Claude on my laptop' }));
  const confirm = await screen.findByRole('dialog', { name: 'Revoke app access' });
  fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke access' }));
  expect(await within(confirm).findByRole('alert')).toHaveTextContent('Could not revoke access');
  fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke access' }));
  expect(await screen.findByText('No connected apps')).toBeInTheDocument();
  expect(api.revokeOauthGrant).toHaveBeenCalledTimes(2);
  // Its agents may no longer be reachable for @mentions (THR-250).
  expect(refreshMentionables).toHaveBeenCalledExactlyOnceWith(workspaceId, true);
});

const option = (id: string, name: string): AgentOption => ({
  id,
  workspaceId,
  name,
  subtitle: null,
  color: null,
  icon: null,
  paused: false,
  tokenIds: [],
});
const reviewer = option('0199a0a0-0000-7000-8000-0000000000a1', 'Reviewer');
const builder = option('0199a0a0-0000-7000-8000-0000000000a2', 'Builder');

it('badges the agents an app acts as, and changes them without reinstalling it', async () => {
  support.multi = true;
  api.oauthGrants.mockResolvedValueOnce({
    grants: [grant],
    agentGrants: [
      {
        tokenId: grant.id,
        agentScope: 'selected',
        agentId: null,
        allowedAgentIds: [reviewer.id, builder.id],
      },
    ],
  });
  show(undefined, [reviewer, builder]);
  const badge = await screen.findByRole('button', {
    name: /^Change agents for Claude on my laptop/,
  });
  expect(badge).toHaveTextContent('2 agents · asAgent required');
  // The badge says who; the line above no longer does.
  expect(screen.getByText('Claude · claude.ai · Studio')).toBeInTheDocument();

  fireEvent.click(badge);
  const dialog = await screen.findByRole('dialog', { name: 'Agents for Claude on my laptop' });
  expect(within(dialog).getByRole('checkbox', { name: /Reviewer/ })).toBeChecked();
  fireEvent.click(within(dialog).getByRole('button', { name: 'One agent' }));
  fireEvent.change(within(dialog).getByLabelText('Agent'), { target: { value: builder.id } });
  // The list is read again after saving: a new agent named there has its id only on the server.
  api.oauthGrants.mockResolvedValue({
    grants: [grant],
    agentGrants: [
      { tokenId: grant.id, agentScope: 'pinned', agentId: builder.id, allowedAgentIds: [] },
    ],
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateOauthGrant).toHaveBeenCalledWith(grant.id, {
      agentScope: 'pinned',
      agent: { id: builder.id },
    }),
  );
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  await waitFor(() => expect(api.oauthGrants).toHaveBeenCalledTimes(2));
  expect(await screen.findByText('Builder')).toBeInTheDocument();
  expect(refresh).toHaveBeenCalled();
  // Which agents the @ picker offers follows the app's agents (THR-250).
  expect(refreshMentionables).toHaveBeenCalledWith(workspaceId, true);
});

it('keeps a revocation that lands before the list read after a change', async () => {
  support.multi = true;
  const listed = {
    grants: [grant],
    agentGrants: [
      { tokenId: grant.id, agentScope: 'all' as const, agentId: null, allowedAgentIds: [] },
    ],
  };
  api.oauthGrants.mockResolvedValueOnce(listed);
  show(undefined, [reviewer, builder]);
  fireEvent.click(
    await screen.findByRole('button', { name: /^Change agents for Claude on my laptop/ }),
  );
  const dialog = await screen.findByRole('dialog', { name: 'Agents for Claude on my laptop' });
  let reread: (value: typeof listed) => void = () => {};
  api.oauthGrants.mockReturnValueOnce(new Promise((resolve) => (reread = resolve)));
  fireEvent.change(within(dialog).getByLabelText('Default agent'), {
    target: { value: reviewer.id },
  });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(dialog).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Revoke Claude on my laptop' }));
  const confirm = await screen.findByRole('dialog', { name: 'Revoke app access' });
  fireEvent.click(within(confirm).getByRole('button', { name: 'Revoke access' }));
  expect(await screen.findByText('No connected apps')).toBeInTheDocument();
  // The list read before the revocation landed comes back with the app still in it.
  await act(async () => reread(listed));
  expect(screen.getByText('No connected apps')).toBeInTheDocument();
});

it('names an app’s agent as before where the server does not share apps', async () => {
  show(undefined, [{ ...reviewer, tokenIds: [grant.id] }]);
  expect(await screen.findByText('Claude · claude.ai · Studio · as Reviewer')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Change agents/ })).toBeNull();
});

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OauthGrant } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';
import { McpSettingsContext } from '@/lib/mcpSettings';

const api = vi.hoisted(() => ({ oauthGrants: vi.fn(), revokeOauthGrant: vi.fn() }));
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

function show(workspaces = [{ id: workspaceId, name: 'Studio' }]) {
  return render(
    <McpSettingsContext
      value={{
        state: {
          status: 'ready',
          inventory: { tokens: [], workspaces, canRename: true, agentGrants: [] },
        },
        retry: vi.fn(),
        refresh: vi.fn(),
        added: vi.fn(),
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
});

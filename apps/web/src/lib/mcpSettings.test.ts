import { act, renderHook, waitFor } from '@testing-library/react';
import type { McpToken, McpTokensResponse } from '@throw/shared';
import { beforeEach, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({ mcpTokens: vi.fn() }));
const refreshMentionables = vi.hoisted(() => vi.fn());
vi.mock('./api', () => ({ api, ApiError: class extends Error {} }));
vi.mock('./mentionables', () => ({ refreshMentionables }));

import { useMcpSettings } from './mcpSettings';

const studio = '0199a0a0-0000-7000-8000-000000000001';
const home = '0199a0a0-0000-7000-8000-000000000003';
const token: McpToken = {
  id: '0199a0a0-0000-7000-8000-000000000002',
  name: 'Code agent',
  workspaceId: studio,
  createdAt: '2026-11-01T12:00:00.000Z',
};
const inventory: McpTokensResponse = {
  tokens: [token],
  workspaces: [
    { id: studio, name: 'Studio' },
    { id: home, name: 'Home' },
  ],
  canRename: true,
  agentGrants: [],
};

beforeEach(() => {
  api.mcpTokens.mockReset().mockResolvedValue(inventory);
  refreshMentionables.mockReset();
});

async function ready() {
  const hook = renderHook(() => useMcpSettings());
  await waitFor(() => expect(hook.result.current.state.status).toBe('ready'));
  return hook;
}

// Which agents a token can act as decides which the @ picker offers (THR-250).
test('asks again who can be mentioned where a token is made, regranted or revoked', async () => {
  const { result } = await ready();

  act(() => result.current.added({ ...token, id: crypto.randomUUID(), workspaceId: home }));
  expect(refreshMentionables).toHaveBeenLastCalledWith(home, true);

  act(() =>
    result.current.regranted({
      tokenId: token.id,
      agentScope: 'all',
      agentId: null,
      allowedAgentIds: [],
    }),
  );
  expect(refreshMentionables).toHaveBeenLastCalledWith(studio, true);

  refreshMentionables.mockReset();
  act(() => result.current.removed(token.id));
  expect(refreshMentionables).toHaveBeenCalledExactlyOnceWith(studio, true);
});

test('leaves the lists alone for a rename', async () => {
  const { result } = await ready();
  act(() => result.current.renamed({ ...token, name: 'Renamed' }));
  expect(refreshMentionables).not.toHaveBeenCalled();
});

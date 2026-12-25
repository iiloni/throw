import { act, renderHook, waitFor } from '@testing-library/react';
import type { Webhook, WebhooksResponse } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';

const inventory: WebhooksResponse = {
  webhooks: [],
  quietWindow: true,
  mentionTargets: true,
  agentTriggers: true,
  filters: true,
  workspaces: [],
};
const webhooks = vi.hoisted(() => vi.fn());
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: { webhooks },
}));
const refresh = vi.hoisted(() => vi.fn());
vi.mock('./webhookQuietMode', () => ({ refreshWebhookQuietMode: refresh }));

import { useWebhookSettings } from './webhookSettings';

const webhook: Webhook = {
  id: '019a0000-0000-7000-8000-00000000000b',
  workspaceId: '019a0000-0000-7000-8000-00000000000a',
  projectId: null,
  name: 'Agent',
  url: 'https://hooks.example.com/',
  ignoreTokenWrites: true,
  enabled: true,
  quietWindowSeconds: 0,
  mentionAgentId: null,
  agentTrigger: 'mentions',
  changeTypes: null,
  statusIds: null,
  ignoreIntegrationWrites: false,
  createdAt: '2026-12-04T10:00:00.000Z',
  lastDeliveryAt: null,
  lastDeliveryStatus: null,
  lastResponseStatus: null,
  lastError: null,
  agentChanges: [],
};

beforeEach(() => {
  webhooks.mockReset();
  webhooks.mockImplementation(async () => inventory);
});

it('asks again about quiet mode whenever a webhook is added, changed or removed', async () => {
  const { result } = renderHook(() => useWebhookSettings());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  expect(refresh).not.toHaveBeenCalled();
  act(() => result.current.added(webhook));
  act(() => result.current.replaced({ ...webhook, enabled: false }));
  act(() => result.current.removed(webhook.id));
  expect(refresh).toHaveBeenCalledTimes(3);
});

it('refreshes behind what is shown, unless the page changed a webhook meanwhile', async () => {
  const { result } = renderHook(() => useWebhookSettings());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  const agents = [
    {
      id: '019a0000-0000-7000-8000-0000000000a1',
      name: 'Reviewer',
      paused: false,
      projectIds: null,
    },
  ];
  const fresh: WebhooksResponse = {
    ...inventory,
    workspaces: [{ id: webhook.workspaceId, name: 'Personal', projects: [], agents }],
  };
  webhooks.mockImplementation(async () => fresh);
  act(() => {
    result.current.refresh();
  });
  // Still shown while it reads, then replaced.
  expect(result.current.state.status).toBe('ready');
  await waitFor(() => expect(result.current.state).toEqual({ status: 'ready', inventory: fresh }));

  let answer: (value: WebhooksResponse) => void = () => {};
  webhooks.mockImplementation(() => new Promise((resolve) => (answer = resolve)));
  act(() => {
    result.current.refresh();
  });
  act(() => result.current.added(webhook));
  await act(async () => answer(inventory));
  // The answer left before the webhook was added, so it is not allowed to drop it.
  expect(result.current.state).toMatchObject({ inventory: { webhooks: [webhook] } });
});

import { act, renderHook, waitFor } from '@testing-library/react';
import type { Webhook, WebhooksResponse } from '@throw/shared';
import { expect, it, vi } from 'vitest';

const inventory: WebhooksResponse = {
  webhooks: [],
  quietWindow: true,
  mentionTargets: true,
  workspaces: [],
};
vi.mock('./api', async (actual) => ({
  ...(await actual<typeof import('./api')>()),
  api: { webhooks: vi.fn(async () => inventory) },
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
  createdAt: '2026-12-04T10:00:00.000Z',
  lastDeliveryAt: null,
  lastDeliveryStatus: null,
  lastResponseStatus: null,
  lastError: null,
};

it('asks again about quiet mode whenever a webhook is added, changed or removed', async () => {
  const { result } = renderHook(() => useWebhookSettings());
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  expect(refresh).not.toHaveBeenCalled();
  act(() => result.current.added(webhook));
  act(() => result.current.replaced({ ...webhook, enabled: false }));
  act(() => result.current.removed(webhook.id));
  expect(refresh).toHaveBeenCalledTimes(3);
});

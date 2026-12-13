import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Webhook, WebhooksResponse } from '@throw/shared';
import type { ReactNode } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { WebhookSettingsContext } from '@/lib/webhookSettings';
import { Webhooks } from './Webhooks';

const api = vi.hoisted(() => ({ createWebhook: vi.fn(), updateWebhook: vi.fn() }));
vi.mock('@/lib/api', () => ({ api, ApiError: class extends Error {} }));
vi.mock('@/components/ManagementSurface/ManagementSurface', () => ({
  ManagementSurface: ({
    open,
    title,
    children,
  }: {
    open: boolean;
    title: string;
    children: ReactNode;
  }) =>
    open && (
      <section role="dialog" aria-label={title}>
        {children}
      </section>
    ),
}));

beforeEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
  // The Switch measures itself.
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

const handlers = {
  retry: vi.fn(),
  refresh: vi.fn(),
  added: vi.fn(),
  replaced: vi.fn(),
  removed: vi.fn(),
};
const hookId = '019a0000-0000-7000-8000-000000000001';
const agent: Webhook = {
  id: hookId,
  workspaceId: '019a0000-0000-7000-8000-00000000000a',
  projectId: null,
  name: 'Agent',
  url: 'https://hooks.example.com/throw',
  ignoreTokenWrites: true,
  enabled: true,
  quietWindowSeconds: 0,
  mentionAgentId: null,
  agentTrigger: 'mentions',
  createdAt: '2026-11-22T10:00:00.000Z',
  lastDeliveryAt: null,
  lastDeliveryStatus: null,
  lastResponseStatus: null,
  lastError: null,
};

function renderReady(inventory: Partial<WebhooksResponse>) {
  return render(
    <WebhookSettingsContext
      value={{
        state: {
          status: 'ready',
          inventory: {
            webhooks: [],
            quietWindow: true,
            mentionTargets: true,
            agentTriggers: true,
            workspaces: [{ id: agent.workspaceId, name: 'Personal', projects: [], agents: [] }],
            ...inventory,
          },
        },
        ...handlers,
      }}
    >
      <Webhooks />
    </WebhookSettingsContext>,
  );
}
const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const projectId = '019a0000-0000-7000-8000-00000000000b';

test('shows the server requirement without offering webhook actions on an older server', () => {
  render(
    <WebhookSettingsContext value={{ state: { status: 'unavailable' }, ...handlers }}>
      <Webhooks />
    </WebhookSettingsContext>,
  );
  expect(screen.getByText('Webhooks require a newer Throw server')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Create webhook' })).not.toBeInTheDocument();
});

test('lists each webhook with its scope and last delivery, never its secret', () => {
  const base = {
    workspaceId,
    url: 'https://hooks.example.com/throw',
    ignoreTokenWrites: true,
    enabled: true,
    quietWindowSeconds: 0,
    mentionAgentId: null,
    agentTrigger: 'mentions' as const,
    createdAt: '2026-11-22T10:00:00.000Z',
    lastResponseStatus: 500,
    lastDeliveryStatus: 'error' as const,
    lastDeliveryAt: '2026-11-22T10:05:00.000Z',
    lastError: 'The receiver answered HTTP 500',
  };
  render(
    <WebhookSettingsContext
      value={{
        state: {
          status: 'ready',
          inventory: {
            webhooks: [
              { ...base, id: '019a0000-0000-7000-8000-000000000001', name: 'Agent', projectId },
              {
                ...base,
                id: '019a0000-0000-7000-8000-000000000002',
                name: 'Left behind',
                workspaceId: '019a0000-0000-7000-8000-00000000000c',
                projectId: null,
              },
            ],
            quietWindow: true,
            mentionTargets: true,
            agentTriggers: true,
            workspaces: [
              {
                id: workspaceId,
                name: 'Personal',
                projects: [{ id: projectId, name: 'Throw', key: 'THR' }],
                agents: [],
              },
            ],
          },
        },
        ...handlers,
      }}
    >
      <Webhooks />
    </WebhookSettingsContext>,
  );
  expect(screen.getByText(/^Personal · Throw · Failed .*HTTP 500$/)).toBeInTheDocument();
  expect(screen.getByRole('switch', { name: 'Deliver to Agent' })).toBeChecked();
  expect(screen.getByRole('button', { name: 'Edit Agent' })).toBeInTheDocument();
  expect(screen.getByText('Workspace access ended')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Delete Left behind' })).toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Deliver to Left behind' })).not.toBeInTheDocument();
});

test("names a webhook's quiet window on its row", () => {
  renderReady({
    webhooks: [
      { ...agent, quietWindowSeconds: 120 },
      { ...agent, id: '019a0000-0000-7000-8000-000000000002', name: 'Now', quietWindowSeconds: 0 },
      {
        ...agent,
        id: '019a0000-0000-7000-8000-000000000003',
        name: 'Paused',
        quietWindowSeconds: 30,
        enabled: false,
      },
    ],
  });
  expect(
    screen.getByText('Personal · All projects · 2 minutes quiet window · No deliveries yet'),
  ).toBeInTheDocument();
  expect(screen.getByText('Personal · All projects · No deliveries yet')).toBeInTheDocument();
  expect(screen.getByText('Personal · All projects · Off')).toBeInTheDocument();
});

test('creates a webhook with a quiet window', async () => {
  api.createWebhook.mockResolvedValue({
    secret: 'throw_whsec_x',
    webhook: { ...agent, quietWindowSeconds: 60 },
  });
  renderReady({});
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  const form = screen.getByRole('dialog', { name: 'Create webhook' });
  const quiet = screen.getByLabelText('Quiet window');
  expect(quiet).toHaveValue('0');
  expect(screen.getByText('Sends a notice for every change as it happens.')).toBeInTheDocument();
  expect(
    [...form.querySelectorAll('option')].map((option) => option.textContent).slice(-6),
  ).toEqual([
    'Send at once',
    'Wait 30 seconds',
    'Wait 1 minute',
    'Wait 2 minutes',
    'Wait 5 minutes',
    'Wait 10 minutes',
  ]);
  fireEvent.change(quiet, { target: { value: '60' } });
  expect(screen.getByText(/waits until it is named or changed/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)!);
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).toMatchObject({ quietWindowSeconds: 60 });
  expect(handlers.added).toHaveBeenCalledWith({ ...agent, quietWindowSeconds: 60 });
});

test('leaves the quiet window out for a server that does not support it', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady({ quietWindow: false, webhooks: [agent] });
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  expect(screen.queryByLabelText('Quiet window')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));

  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.queryByLabelText('Quiet window')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)!);
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).not.toHaveProperty('quietWindowSeconds');
});

test('saves only a changed quiet window, and offers one set elsewhere', async () => {
  api.updateWebhook.mockResolvedValue({ webhook: { ...agent, quietWindowSeconds: 0 } });
  renderReady({ webhooks: [{ ...agent, quietWindowSeconds: 45 }] });
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  const quiet = screen.getByLabelText('Quiet window');
  expect(quiet).toHaveValue('45');
  expect(screen.getByRole('option', { name: 'Wait 45 seconds' })).toBeInTheDocument();
  fireEvent.change(quiet, { target: { value: '0' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateWebhook).toHaveBeenCalled());
  expect(api.updateWebhook).toHaveBeenCalledWith(hookId, { quietWindowSeconds: 0 });
  expect(handlers.replaced).toHaveBeenCalledWith({ ...agent, quietWindowSeconds: 0 });
});

const reviewerId = '019a0000-0000-7000-8000-0000000000a1';
const orchestratorId = '019a0000-0000-7000-8000-0000000000a2';
const withAgents = {
  workspaces: [
    {
      id: workspaceId,
      name: 'Personal',
      projects: [],
      agents: [
        { id: reviewerId, name: 'Reviewer', paused: false, projectIds: null },
        { id: orchestratorId, name: 'Orchestrator', paused: false, projectIds: null },
      ],
    },
  ],
};

test("creates a webhook that wakes on one of the user's agents' mentions", async () => {
  const created = { ...agent, mentionAgentId: reviewerId };
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: created });
  renderReady(withAgents);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  const linked = screen.getByLabelText('Agent');
  expect(linked).toHaveValue('');
  expect(
    screen.getByText('Sends every task, comment and project change in every project.'),
  ).toBeInTheDocument();
  expect([...linked.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    'None',
    '@Reviewer',
    '@Orchestrator',
  ]);
  fireEvent.change(linked, { target: { value: reviewerId } });
  expect(screen.getByText(/Wakes @Reviewer, within its access/)).toBeInTheDocument();
  // Without a project it can only send the agent's mentions, and says how to get more.
  expect(screen.getByRole('group', { name: 'Sends' })).toHaveTextContent(
    'Mentions and replies anywhere it can reach',
  );
  expect(screen.getByText(/Choose a project to also send every change in it/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)!);
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).toMatchObject({ mentionAgentId: reviewerId });
  expect(handlers.added).toHaveBeenCalledWith(created);
});

test('names the agent a webhook wakes on its row, and can follow every change again', async () => {
  api.updateWebhook.mockResolvedValue({ webhook: agent });
  renderReady({ ...withAgents, webhooks: [{ ...agent, mentionAgentId: reviewerId }] });
  expect(
    screen.getByText(
      'Personal · All projects · When @Reviewer is mentioned or replied to · No deliveries yet',
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  const linked = screen.getByLabelText('Agent');
  expect(linked).toHaveValue(reviewerId);
  fireEvent.change(linked, { target: { value: '' } });
  expect(screen.queryByRole('group', { name: 'Sends' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateWebhook).toHaveBeenCalled());
  expect(api.updateWebhook).toHaveBeenCalledWith(hookId, { mentionAgentId: null });
});

test('offers no mention target without agents or on an older server', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  const { unmount } = renderReady({});
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.queryByLabelText('Agent')).not.toBeInTheDocument();
  unmount();

  renderReady({ ...withAgents, mentionTargets: false });
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.queryByLabelText('Agent')).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)!);
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).not.toHaveProperty('mentionAgentId');
});

test('reads the list again on arriving, for agents made on other Settings pages', () => {
  handlers.refresh.mockClear();
  renderReady({});
  expect(handlers.refresh).toHaveBeenCalledTimes(1);
});

const docsId = '019a0000-0000-7000-8000-00000000000d';
/** An orchestrator that reaches only Docs, a reviewer that is paused. */
const scoped = {
  workspaces: [
    {
      id: workspaceId,
      name: 'Personal',
      projects: [
        { id: projectId, name: 'Throw', key: 'THR' },
        { id: docsId, name: 'Docs', key: 'DOC' },
      ],
      agents: [
        { id: reviewerId, name: 'Reviewer', paused: true, projectIds: null },
        { id: orchestratorId, name: 'Orchestrator', paused: false, projectIds: [docsId] },
      ],
    },
  ],
};

async function fillAndCreate() {
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)!);
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  return api.createWebhook.mock.calls[0]![0];
}

test("creates one webhook for every change in a project and an agent's mentions anywhere (THR-252)", async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady(scoped);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  // A choice only once an agent and a project are both chosen, starting with both.
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: orchestratorId } });
  expect(screen.queryByRole('combobox', { name: 'Sends' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: docsId } });
  const sends = screen.getByRole('combobox', { name: 'Sends' });
  expect(sends).toHaveValue('project_and_mentions');
  expect([...sends.querySelectorAll('option')].map((option) => option.textContent)).toEqual([
    'Every change in Docs, and mentions and replies anywhere',
    'Only mentions and replies in Docs',
  ]);
  expect(screen.getByText(/A mention in Docs is sent once/)).toBeInTheDocument();
  fireEvent.change(sends, { target: { value: 'mentions' } });
  expect(screen.getByText(/Only comments in Docs that mention @Orchestrator/)).toBeInTheDocument();
  fireEvent.change(sends, { target: { value: 'project_and_mentions' } });
  expect(await fillAndCreate()).toMatchObject({
    projectId: docsId,
    mentionAgentId: orchestratorId,
    agentTrigger: 'project_and_mentions',
  });
});

test("refuses a project out of the agent's reach, and flags a paused agent (THR-252)", () => {
  renderReady(scoped);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.getByRole('option', { name: '@Reviewer (paused)' })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: projectId } });
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: orchestratorId } });
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  expect(screen.getByRole('alert')).toHaveTextContent('@Orchestrator can’t reach Throw');
  expect(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)).toBeDisabled();

  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: reviewerId } });
  expect(screen.getByRole('status')).toHaveTextContent('@Reviewer is paused');
  expect(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)).toBeEnabled();
});

test('names the trigger and any reach problem on the row, and lets an out-of-reach one be renamed (THR-252)', async () => {
  const linked = {
    ...agent,
    projectId,
    mentionAgentId: orchestratorId,
    agentTrigger: 'project_and_mentions' as const,
  };
  api.updateWebhook.mockResolvedValue({ webhook: { ...linked, name: 'Renamed' } });
  renderReady({ ...scoped, webhooks: [linked] });
  expect(
    screen.getByText(
      'Personal · Throw · Every change, and when @Orchestrator is mentioned or replied to anywhere · @Orchestrator can’t reach Throw · No deliveries yet',
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  expect(screen.getByRole('combobox', { name: 'Sends' })).toHaveValue('project_and_mentions');
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(api.updateWebhook).toHaveBeenCalledWith(hookId, { name: 'Renamed' }));
});

test('moves a project change back to mentions alone when the project is cleared (THR-252)', async () => {
  const linked = {
    ...agent,
    projectId: docsId,
    mentionAgentId: orchestratorId,
    agentTrigger: 'project_and_mentions' as const,
  };
  api.updateWebhook.mockResolvedValue({ webhook: linked });
  renderReady({ ...scoped, webhooks: [linked] });
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  fireEvent.change(screen.getByLabelText('Project in Personal'), { target: { value: '' } });
  expect(screen.queryByRole('combobox', { name: 'Sends' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateWebhook).toHaveBeenCalledWith(hookId, {
      projectId: null,
      agentTrigger: 'mentions',
    }),
  );
});

test('offers no trigger and sends none to a server before THR-252', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady({ ...scoped, agentTriggers: false });
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: projectId } });
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: orchestratorId } });
  expect(screen.queryByRole('combobox', { name: 'Sends' })).not.toBeInTheDocument();
  expect(screen.getByRole('group', { name: 'Sends' })).toHaveTextContent(
    'Mentions and replies in Throw',
  );
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(await fillAndCreate()).not.toHaveProperty('agentTrigger');
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  changeTypes: null,
  statusIds: null,
  ignoreIntegrationWrites: false,
  createdAt: '2026-11-22T10:00:00.000Z',
  lastDeliveryAt: null,
  lastDeliveryStatus: null,
  lastResponseStatus: null,
  lastError: null,
  agentChanges: [],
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
            filters: true,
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
    changeTypes: null,
    statusIds: null,
    ignoreIntegrationWrites: false,
    createdAt: '2026-11-22T10:00:00.000Z',
    lastResponseStatus: 500,
    lastDeliveryStatus: 'error' as const,
    lastDeliveryAt: '2026-11-22T10:05:00.000Z',
    lastError: 'The receiver answered HTTP 500',
    agentChanges: [],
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
            filters: true,
            workspaces: [
              {
                id: workspaceId,
                name: 'Personal',
                projects: [{ id: projectId, name: 'Throw', key: 'THR', statuses: [] }],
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
        { id: projectId, name: 'Throw', key: 'THR', statuses: [] },
        { id: docsId, name: 'Docs', key: 'DOC', statuses: [] },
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

const nextId = '019a0000-0000-7000-8000-000000000101';
const reviewId = '019a0000-0000-7000-8000-000000000102';
const doneId = '019a0000-0000-7000-8000-000000000103';
/** A project with lanes to filter by (THR-165). */
const lanes = {
  workspaces: [
    {
      ...scoped.workspaces[0]!,
      projects: [
        {
          id: projectId,
          name: 'Throw',
          key: 'THR',
          statuses: [
            { id: nextId, name: 'Next', category: 'active' as const },
            { id: reviewId, name: 'Review', category: 'active' as const },
            { id: doneId, name: 'Done', category: 'done' as const },
          ],
        },
        scoped.workspaces[0]!.projects[1]!,
      ],
    },
  ],
};

test('creates a webhook with every change until it is narrowed (THR-165)', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady(lanes);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  expect(screen.getByRole('combobox', { name: 'Changes' })).toHaveValue('every');
  // Statuses are a project's: none to choose from without one.
  expect(screen.queryByRole('combobox', { name: 'Status changes' })).not.toBeInTheDocument();
  expect(await fillAndCreate()).toMatchObject({
    changeTypes: null,
    statusIds: null,
    ignoreIntegrationWrites: false,
  });
});

test('narrows a webhook to some kinds of change, some statuses and no GitHub (THR-165)', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady(lanes);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: projectId } });

  fireEvent.change(screen.getByRole('combobox', { name: 'Changes' }), {
    target: { value: 'some' },
  });
  const kinds = screen.getByRole('group', { name: 'Changes' });
  // Narrowing starts from every kind, to take away what is not wanted.
  expect(within(kinds).getAllByRole('checkbox', { checked: true })).toHaveLength(7);
  fireEvent.click(within(kinds).getByRole('checkbox', { name: 'Edits' }));
  fireEvent.click(within(kinds).getByRole('checkbox', { name: 'GitHub links' }));

  fireEvent.change(screen.getByRole('combobox', { name: 'Status changes' }), {
    target: { value: 'some' },
  });
  expect(screen.getByText('Choose at least one status.')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Agent' } });
  fireEvent.change(screen.getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  expect(screen.getAllByRole('button', { name: 'Create webhook' }).at(-1)).toBeDisabled();
  const statuses = screen.getByRole('group', { name: 'Status changes' });
  fireEvent.click(within(statuses).getByRole('checkbox', { name: 'Done' }));
  fireEvent.click(within(statuses).getByRole('checkbox', { name: 'Next' }));
  fireEvent.click(screen.getByRole('switch', { name: 'Ignore GitHub writes' }));

  expect(await fillAndCreate()).toMatchObject({
    projectId,
    changeTypes: ['created', 'moved', 'deleted', 'comments', 'structure'],
    // In board order, whatever order they were chosen in.
    statusIds: [nextId, doneId],
    ignoreIntegrationWrites: true,
  });
});

test('leaves filters off an agent’s mentions alone, and says they never narrow its mentions (THR-165)', () => {
  renderReady(lanes);
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: reviewerId } });
  expect(screen.queryByRole('combobox', { name: 'Changes' })).not.toBeInTheDocument();
  expect(screen.queryByRole('switch', { name: 'Ignore GitHub writes' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: projectId } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Changes' }), {
    target: { value: 'some' },
  });
  expect(screen.getByText(/Mentions of @Reviewer and replies to it are sent/)).toBeInTheDocument();
  fireEvent.change(screen.getByRole('combobox', { name: 'Sends' }), {
    target: { value: 'mentions' },
  });
  expect(screen.queryByRole('combobox', { name: 'Changes' })).not.toBeInTheDocument();
});

test('names a webhook’s filters on its row and sends only what changed (THR-165)', async () => {
  const filtered = {
    ...agent,
    projectId,
    changeTypes: ['moved' as const, 'comments' as const],
    statusIds: [nextId, doneId],
    ignoreIntegrationWrites: true,
  };
  api.updateWebhook.mockResolvedValue({ webhook: filtered });
  renderReady({ ...lanes, webhooks: [filtered] });
  expect(
    screen.getByText(
      'Personal · Throw · Moves, comments · Moves to or from Next, Done · Skips GitHub · No deliveries yet',
    ),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  const statuses = screen.getByRole('group', { name: 'Status changes' });
  fireEvent.click(within(statuses).getByRole('checkbox', { name: 'Review' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateWebhook).toHaveBeenCalledWith(hookId, {
      statusIds: [nextId, reviewId, doneId],
    }),
  );
});

test('clears a status filter with its project, and brings it back with it (THR-165)', async () => {
  const filtered = { ...agent, projectId, statusIds: [nextId] };
  api.updateWebhook.mockResolvedValue({ webhook: filtered });
  renderReady({ ...lanes, webhooks: [filtered] });
  fireEvent.click(screen.getByRole('button', { name: 'Edit Agent' }));
  const project = screen.getByLabelText('Project in Personal');
  fireEvent.change(project, { target: { value: docsId } });
  fireEvent.change(project, { target: { value: projectId } });
  expect(screen.getByRole('combobox', { name: 'Status changes' })).toHaveValue('some');
  fireEvent.change(project, { target: { value: '' } });
  expect(screen.queryByRole('combobox', { name: 'Status changes' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateWebhook).toHaveBeenCalledWith(hookId, { projectId: null, statusIds: null }),
  );
});

test('offers and sends no filters to a server before THR-165', async () => {
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: agent });
  renderReady({ ...lanes, filters: false });
  fireEvent.click(screen.getByRole('button', { name: 'Create webhook' }));
  fireEvent.change(screen.getByLabelText('Project'), { target: { value: projectId } });
  expect(screen.queryByRole('combobox', { name: 'Changes' })).not.toBeInTheDocument();
  const body = await fillAndCreate();
  expect(body).not.toHaveProperty('changeTypes');
  expect(body).not.toHaveProperty('ignoreIntegrationWrites');
});

test('shows what an agent changed under its webhook, and puts it back (THR-332)', async () => {
  const [next, done] = [
    '019a0000-0000-7000-8000-0000000000d1',
    '019a0000-0000-7000-8000-0000000000d2',
  ];
  const changed: Webhook = {
    ...agent,
    projectId,
    statusIds: [done],
    quietWindowSeconds: 30,
    agentChanges: [
      {
        id: '019a0000-0000-7000-8000-0000000000e1',
        agent: { id: '019a0000-0000-7000-8000-0000000000a1', name: 'Orchestrator' },
        viaTokenName: 'T3 Code',
        fields: [
          { field: 'statusIds', before: [next, done], after: [done] },
          { field: 'quietWindowSeconds', before: 0, after: 30 },
        ],
        createdAt: '2026-12-25T07:12:00.000Z',
      },
    ],
  };
  const workspaces = (statuses: [string, string][]) => [
    {
      id: workspaceId,
      name: 'Personal',
      agents: [],
      projects: [
        {
          id: projectId,
          name: 'Site',
          key: 'SITE',
          statuses: statuses.map(([id, name]) => ({ id, name, category: 'active' as const })),
        },
      ],
    },
  ];
  const all: [string, string][] = [
    [next, 'Next'],
    [done, 'Done'],
  ];
  const view = renderReady({ webhooks: [changed], workspaces: workspaces(all) });
  fireEvent.click(
    screen.getByRole('button', { name: /^Orchestrator changed status changes, quiet window/ }),
  );
  const item = screen.getByRole('listitem');
  expect(item).toHaveTextContent('Status changes: Next, DoneDone');
  expect(item).toHaveTextContent('Quiet window: Send at once30 seconds');
  api.updateWebhook.mockResolvedValue({ webhook: agent });
  fireEvent.click(within(item).getByRole('button', { name: /^Undo/ }));
  await waitFor(() => expect(handlers.replaced).toHaveBeenCalledWith(agent));
  expect(api.updateWebhook).toHaveBeenCalledWith(hookId, {
    statusIds: [next, done],
    quietWindowSeconds: 0,
    undoes: changed.agentChanges[0]!.id,
  });
  view.unmount();

  // With one of the old statuses gone, there is nothing to go back to.
  renderReady({ webhooks: [changed], workspaces: workspaces([[done, 'Done']]) });
  fireEvent.click(screen.getByRole('button', { name: /^Orchestrator changed/ }));
  expect(screen.getByRole('listitem')).toHaveTextContent('Done, a missing status');
  expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  cleanup();

  // Following another project since, it still names the statuses it had, with no way back.
  renderReady({
    webhooks: [{ ...changed, projectId: null, statusIds: null }],
    workspaces: workspaces(all),
  });
  fireEvent.click(screen.getByRole('button', { name: /^Orchestrator changed/ }));
  expect(screen.getByRole('listitem')).toHaveTextContent('Status changes: Next, DoneDone');
  expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  cleanup();

  // An agent's mentions alone take no filters, so an old filter cannot come back either.
  const widened = {
    ...changed,
    projectId: null,
    mentionAgentId: changed.agentChanges[0]!.agent.id,
    agentTrigger: 'mentions' as const,
    changeTypes: null,
    statusIds: null,
    agentChanges: [
      {
        ...changed.agentChanges[0]!,
        fields: [{ field: 'changeTypes', before: ['moved'], after: null }],
      },
    ],
  };
  renderReady({ webhooks: [widened], workspaces: workspaces([[done, 'Done']]) });
  fireEvent.click(screen.getByRole('button', { name: /^Orchestrator changed kinds of change/ }));
  expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
});

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Agent, Project, Webhook, WebhooksResponse, Workspace } from '@throw/shared';
import { beforeEach, expect, test, vi } from 'vitest';

const api = vi.hoisted(() => ({
  agents: vi.fn(),
  createAgent: vi.fn(),
  updateAgent: vi.fn(),
  deleteAgent: vi.fn(),
  mergeAgent: vi.fn(),
  moveAgentConnection: vi.fn(),
  createWebhook: vi.fn(),
  updateWebhook: vi.fn(),
}));
const refreshMentionables = vi.hoisted(() => vi.fn());
const support = vi.hoisted(() => ({ agentAccess: true, ensureAgentAccess: vi.fn() }));
vi.mock('@/lib/media', () => ({ useDesktop: () => true }));
vi.mock('@/lib/mentionables', () => ({ refreshMentionables }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));
vi.mock('@/lib/compatibility', () => ({
  useMcpInstructionWritesSupport: () => true,
  useMcpSettingWritesSupport: () => true,
  useInstructionsSupport: () => true,
  useAgentAccessSupport: () => support.agentAccess,
  ensureAgentAccessSupport: support.ensureAgentAccess,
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
import { WebhookSettingsContext } from '@/lib/webhookSettings';
import { AgentSettings, sharedDeleteNotice } from './AgentSettings';

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const workspace = {
  id: '0199a0a0-0000-7000-8000-000000000001',
  name: 'Studio',
} as Workspace;
const project = (id: string, name: string, key: string) =>
  ({
    id: `0199a0a0-0000-7000-8000-0000000000${id}`,
    workspaceId: workspace.id,
    name,
    key,
    color: 'teal',
    icon: null,
  }) as Project;
const site = project('b1', 'Site', 'SITE');
const docs = project('b2', 'Docs', 'DOC');
const projects = [site, docs];
const agent = (id: string, name: string, extra: Partial<Agent> = {}): Agent => ({
  id: `0199a0a0-0000-7000-8000-0000000000${id}`,
  workspaceId: workspace.id,
  name,
  subtitle: null,
  color: null,
  icon: null,
  instructions: null,
  paused: false,
  access: 'full',
  projectIds: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  connections: [],
  sharedConnections: [],
  agentChanges: [],
  ...extra,
});
const reviewer = agent('a1', 'Reviewer', {
  subtitle: 'Reviews PRs and specs',
  color: 'violet',
  connections: [
    {
      id: '0199a0a0-0000-7000-8000-0000000000c1',
      kind: 'token',
      name: 'T3 Code laptop',
      clientName: null,
      createdAt: '2026-12-01T12:00:00.000Z',
      lastUsedAt: null,
    },
    {
      id: '0199a0a0-0000-7000-8000-0000000000c2',
      kind: 'app',
      name: 'Claude',
      clientName: 'Claude',
      createdAt: '2026-12-01T12:00:00.000Z',
      lastUsedAt: '2026-12-02T09:30:00.000Z',
    },
  ],
});
const spare = agent('a2', 'Spare');

beforeEach(() => {
  for (const call of Object.values(api)) call.mockReset();
  refreshMentionables.mockReset();
  support.agentAccess = true;
  support.ensureAgentAccess.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});

async function show(agents: Agent[] = [reviewer, spare]) {
  api.agents.mockResolvedValue({ agents });
  render(<AgentSettings workspace={workspace} projects={projects} />);
  return screen.findByRole('region', { name: agents[0]?.name ?? 'Agents' });
}

test('lists each agent with its role, look and connections, apart from their names', async () => {
  const card = await show();
  expect(api.agents).toHaveBeenCalledWith(workspace.id, expect.anything());
  expect(within(card).getByText('Reviews PRs and specs')).toBeInTheDocument();
  expect(card.querySelector('[data-color="violet"]')).not.toBeNull();
  expect(within(card).getByText('T3 Code laptop')).toBeInTheDocument();
  expect(within(card).getByText('Token · Not used yet')).toBeInTheDocument();
  expect(within(card).getByText(/^Claude · Last used/)).toBeInTheDocument();
  // Something is connected, so it can be merged but not deleted.
  expect(within(card).queryByRole('button', { name: 'Delete agent' })).toBeNull();
  const empty = screen.getByRole('region', { name: 'Spare' });
  expect(within(empty).getByText('Nothing connected')).toBeInTheDocument();
  expect(within(empty).getByRole('button', { name: 'Delete agent' })).toBeInTheDocument();
});

test('says so on a server without agents', async () => {
  api.agents.mockRejectedValue(new ApiError(404, 'Not found'));
  render(<AgentSettings workspace={workspace} projects={projects} />);
  expect(await screen.findByText('Agents require a newer Throw server')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'New agent' })).toBeNull();
});

test('says so where the server is too old to be asked', async () => {
  api.agents.mockRejectedValue(new CompatibilityError('server-too-old'));
  render(<AgentSettings workspace={workspace} projects={projects} />);
  expect(await screen.findByText('Agents require a newer Throw server')).toBeInTheDocument();
});

test('pauses and resumes an agent, and refreshes how mentions read', async () => {
  const card = await show();
  api.updateAgent.mockResolvedValue({ ...reviewer, paused: true });
  fireEvent.click(within(card).getByRole('switch', { name: 'Pause Reviewer' }));
  await waitFor(() => expect(api.updateAgent).toHaveBeenCalledWith(reviewer.id, { paused: true }));
  await waitFor(() =>
    expect(within(card).getByRole('switch', { name: 'Pause Reviewer' })).toBeChecked(),
  );
  expect(refreshMentionables).toHaveBeenCalledWith(workspace.id, true);
});

test('saves role instructions when the field is left', async () => {
  const card = await show();
  api.updateAgent.mockResolvedValue({ ...reviewer, instructions: 'Never merge.' });
  const field = within(card).getByLabelText('Role instructions');
  fireEvent.change(field, { target: { value: 'Never merge.' } });
  fireEvent.blur(field);
  await waitFor(() =>
    expect(api.updateAgent).toHaveBeenCalledWith(reviewer.id, { instructions: 'Never merge.' }),
  );
});

test('keeps role instructions that could not be saved', async () => {
  const card = await show();
  api.updateAgent.mockRejectedValue(new ApiError(500, 'Down'));
  const field = within(card).getByLabelText('Role instructions');
  fireEvent.change(field, { target: { value: 'Never merge.' } });
  fireEvent.blur(field);
  await waitFor(() => expect(api.updateAgent).toHaveBeenCalled());
  await waitFor(() =>
    expect(within(card).getByText('Saves when you leave the field.')).toBeInTheDocument(),
  );
  expect(within(card).getByLabelText('Role instructions')).toHaveValue('Never merge.');
});

test('keeps both of two saves that land out of order', async () => {
  const card = await show();
  let pause: (agent: Agent) => void = () => undefined;
  api.updateAgent.mockImplementationOnce(() => new Promise((resolve) => (pause = resolve)));
  fireEvent.click(within(card).getByRole('switch', { name: 'Pause Reviewer' }));
  api.updateAgent.mockResolvedValueOnce({ ...spare, paused: true });
  fireEvent.click(
    within(screen.getByRole('region', { name: 'Spare' })).getByRole('switch', {
      name: 'Pause Spare',
    }),
  );
  await waitFor(() =>
    expect(
      within(screen.getByRole('region', { name: 'Spare' })).getByRole('switch', {
        name: 'Pause Spare',
      }),
    ).toBeChecked(),
  );
  pause({ ...reviewer, paused: true });
  await waitFor(() =>
    expect(within(card).getByRole('switch', { name: 'Pause Reviewer' })).toBeChecked(),
  );
  expect(
    within(screen.getByRole('region', { name: 'Spare' })).getByRole('switch', {
      name: 'Pause Spare',
    }),
  ).toBeChecked();
});

test('creates an agent with a name, role and color', async () => {
  await show();
  const created = agent('a3', 'Designer', { subtitle: 'Draws things', color: 'teal' });
  api.createAgent.mockResolvedValue(created);
  fireEvent.click(screen.getByRole('button', { name: 'New agent' }));
  const dialog = await screen.findByRole('dialog', { name: 'New agent' });
  fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Designer' } });
  fireEvent.change(within(dialog).getByLabelText(/^Role/), { target: { value: 'Draws things' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Teal' }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Create agent' }));
  await waitFor(() =>
    expect(api.createAgent).toHaveBeenCalledWith({
      workspaceId: workspace.id,
      name: 'Designer',
      subtitle: 'Draws things',
      color: 'teal',
      icon: null,
    }),
  );
  expect(await screen.findByRole('region', { name: 'Designer' })).toBeInTheDocument();
});

test('says when a name is already taken', async () => {
  const card = await show();
  api.updateAgent.mockRejectedValue(new ApiError(409, 'Name taken'));
  fireEvent.click(within(card).getByRole('button', { name: 'Edit Reviewer' }));
  const dialog = await screen.findByRole('dialog', { name: 'Edit Reviewer' });
  fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Spare' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'You already have an agent of that name here.',
  );
});

test('moves a connection to another agent', async () => {
  const card = await show();
  const [laptop, app] = reviewer.connections;
  api.moveAgentConnection.mockResolvedValue({
    agents: [
      { ...reviewer, connections: [app!] },
      { ...spare, connections: [laptop!] },
    ],
  });
  fireEvent.click(
    within(card).getByRole('button', { name: 'Move T3 Code laptop to another agent' }),
  );
  const dialog = await screen.findByRole('dialog', { name: 'Move to another agent' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
  await waitFor(() => expect(api.moveAgentConnection).toHaveBeenCalledWith(spare.id, laptop!.id));
  const target = screen.getByRole('region', { name: 'Spare' });
  await waitFor(() => expect(within(target).getByText('T3 Code laptop')).toBeInTheDocument());
});

test('merges an agent into another, which takes its connections', async () => {
  const card = await show();
  api.mergeAgent.mockResolvedValue({ ...spare, connections: reviewer.connections });
  fireEvent.click(within(card).getByRole('button', { name: 'Merge into another agent' }));
  const dialog = await screen.findByRole('dialog', { name: 'Merge Reviewer' });
  expect(dialog).toHaveTextContent('This cannot be undone.');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Merge' }));
  await waitFor(() => expect(api.mergeAgent).toHaveBeenCalledWith(reviewer.id, spare.id));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Reviewer' })).toBeNull());
  expect(
    within(screen.getByRole('region', { name: 'Spare' })).getByText('T3 Code laptop'),
  ).toBeInTheDocument();
});

test('deletes an agent with nothing connected', async () => {
  await show();
  api.deleteAgent.mockResolvedValue(new Response(null, { status: 204 }));
  const empty = screen.getByRole('region', { name: 'Spare' });
  fireEvent.click(within(empty).getByRole('button', { name: 'Delete agent' }));
  const dialog = await screen.findByRole('dialog', { name: 'Delete Spare' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete agent' }));
  await waitFor(() => expect(api.deleteAgent).toHaveBeenCalledWith(spare.id));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Spare' })).toBeNull());
});

const shared = (
  id: string,
  name: string,
  extra: Partial<Agent['sharedConnections'][number]> = {},
) => ({
  id: `0199a0a0-0000-7000-8000-0000000000${id}`,
  kind: 'token' as const,
  name,
  clientName: null,
  createdAt: '2026-12-01T12:00:00.000Z',
  lastUsedAt: null,
  agentScope: 'selected' as const,
  isDefault: false,
  ...extra,
});

test('lists shared tokens and apps apart, badged, without moving them', async () => {
  await show([
    reviewer,
    agent('a2', 'Spare', {
      sharedConnections: [
        shared('d1', 'Harness', { isDefault: true }),
        shared('d2', 'Claude team', { kind: 'app', clientName: 'Claude', agentScope: 'all' }),
      ],
    }),
  ]);
  const card = screen.getByRole('region', { name: 'Spare' });
  expect(within(card).queryByText('Nothing connected')).toBeNull();
  expect(within(card).getAllByText('Shared')).toHaveLength(2);
  expect(
    within(card).getByText('Token · Selected agents · Default · Not used yet'),
  ).toBeInTheDocument();
  expect(within(card).getByText('Claude · All agents · Not used yet')).toBeInTheDocument();
  expect(within(card).queryByRole('button', { name: /^Move / })).toBeNull();
  // Shared ones do not hold the agent; only pinned ones do.
  expect(within(card).getByRole('button', { name: 'Delete agent' })).toBeInTheDocument();
});

test('warns that deleting an agent leaves its shared tokens without it', async () => {
  await show([
    reviewer,
    agent('a2', 'Spare', {
      sharedConnections: [shared('d1', 'Harness', { isDefault: true })],
    }),
  ]);
  const card = screen.getByRole('region', { name: 'Spare' });
  fireEvent.click(within(card).getByRole('button', { name: 'Delete agent' }));
  const dialog = await screen.findByRole('dialog', { name: 'Delete Spare' });
  expect(dialog).toHaveTextContent(
    '“Harness” is shared with other agents. It stays connected, but can no longer act as Spare. Its calls will have to name their agent, since this was its default.',
  );
});

test('words the delete warning for several shared tokens', () => {
  expect(
    sharedDeleteNotice({
      name: 'Spare',
      sharedConnections: [shared('d1', 'A'), shared('d2', 'B', { isDefault: true })],
    }),
  ).toBe(
    '2 shared tokens and apps stay connected, but can no longer act as Spare. The one that defaulted to it will have to name an agent on every call.',
  );
  expect(sharedDeleteNotice({ name: 'Spare', sharedConnections: [] })).toBeNull();
});

test('shows each agent’s access and limits it to a tier and chosen projects', async () => {
  const card = await show([
    { ...reviewer, access: 'read_comment', projectIds: [site.id] },
    { ...spare, access: 'contributor', projectIds: [] },
  ]);
  expect(within(card).getByText('Read & comment · Site')).toBeInTheDocument();
  expect(
    within(screen.getByRole('region', { name: 'Spare' })).getByText('Contributor · No projects'),
  ).toBeInTheDocument();

  api.updateAgent.mockResolvedValue({
    ...reviewer,
    access: 'contributor',
    projectIds: [site.id, docs.id],
  });
  fireEvent.click(within(card).getByRole('button', { name: 'Change access for Reviewer' }));
  const dialog = await screen.findByRole('dialog', { name: 'Access for Reviewer' });
  expect(within(dialog).getByRole('radio', { name: /^Read & comment/ })).toBeChecked();
  expect(within(dialog).getByRole('radio', { name: /^Selected projects/ })).toBeChecked();
  fireEvent.click(within(dialog).getByRole('radio', { name: /^Contributor/ }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Docs/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateAgent).toHaveBeenCalledWith(reviewer.id, {
      access: 'contributor',
      projectIds: [site.id, docs.id],
    }),
  );
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(within(card).getByText('Contributor · 2 projects')).toBeInTheDocument();
});

test('gives an agent every project again', async () => {
  const card = await show([{ ...reviewer, projectIds: [site.id] }, spare]);
  api.updateAgent.mockResolvedValue({ ...reviewer, projectIds: null });
  fireEvent.click(within(card).getByRole('button', { name: 'Change access for Reviewer' }));
  const dialog = await screen.findByRole('dialog', { name: 'Access for Reviewer' });
  fireEvent.click(within(dialog).getByRole('radio', { name: /^All projects/ }));
  expect(within(dialog).queryByRole('checkbox')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  await waitFor(() =>
    expect(api.updateAgent).toHaveBeenCalledWith(reviewer.id, {
      access: 'full',
      projectIds: null,
    }),
  );
  await waitFor(() => expect(within(card).getByText('Full · All projects')).toBeInTheDocument());
});

test('offers no access controls on a server without them', async () => {
  support.agentAccess = false;
  const card = await show();
  expect(within(card).queryByText('Access')).toBeNull();
  expect(within(card).queryByRole('button', { name: 'Change access for Reviewer' })).toBeNull();
});

test('asks the server again before saving access, and says when it is too old', async () => {
  const card = await show();
  support.ensureAgentAccess.mockRejectedValue(new CompatibilityError('server-too-old'));
  fireEvent.click(within(card).getByRole('button', { name: 'Change access for Reviewer' }));
  const dialog = await screen.findByRole('dialog', { name: 'Access for Reviewer' });
  fireEvent.click(within(dialog).getByRole('radio', { name: /^Contributor/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'Access needs a newer Throw server.',
  );
  expect(support.ensureAgentAccess).toHaveBeenCalledWith(true);
  expect(api.updateAgent).not.toHaveBeenCalled();
});

const hook: Webhook = {
  id: '0199a0a0-0000-7000-8000-0000000000d1',
  workspaceId: workspace.id,
  projectId: site.id,
  name: 'Orchestrator wake',
  url: 'https://hooks.example.com/throw',
  ignoreTokenWrites: false,
  enabled: true,
  quietWindowSeconds: 0,
  mentionAgentId: reviewer.id,
  agentTrigger: 'project_and_mentions',
  changeTypes: null,
  statusIds: null,
  ignoreIntegrationWrites: false,
  createdAt: '2026-12-01T12:00:00.000Z',
  lastDeliveryAt: null,
  lastDeliveryStatus: null,
  lastResponseStatus: null,
  lastError: null,
  agentChanges: [],
};
const webhookHandlers = {
  retry: vi.fn(),
  refresh: vi.fn(),
  added: vi.fn(),
  replaced: vi.fn(),
  removed: vi.fn(),
};
const inventory = (extra: Partial<WebhooksResponse> = {}): WebhooksResponse => ({
  webhooks: [hook],
  quietWindow: true,
  mentionTargets: true,
  agentTriggers: true,
  filters: true,
  workspaces: [
    {
      id: workspace.id,
      name: workspace.name,
      projects: projects.map(({ id, name, key }) => ({ id, name, key: key ?? '', statuses: [] })),
      agents: [
        { id: reviewer.id, name: 'Reviewer', paused: false, projectIds: [docs.id] },
        { id: spare.id, name: 'Spare', paused: false, projectIds: null },
      ],
    },
  ],
  ...extra,
});

async function showWithWebhooks(webhooks: WebhooksResponse) {
  for (const handler of Object.values(webhookHandlers)) handler.mockReset();
  api.agents.mockResolvedValue({ agents: [reviewer, spare] });
  render(
    <WebhookSettingsContext
      value={{ state: { status: 'ready', inventory: webhooks }, ...webhookHandlers }}
    >
      <AgentSettings workspace={workspace} projects={projects} />
    </WebhookSettingsContext>,
  );
  return screen.findByRole('region', { name: 'Reviewer' });
}

test('lists the webhooks linked to each agent, with what they follow and why they may not send (THR-252)', async () => {
  const card = await showWithWebhooks(inventory());
  // The list is read again on arriving, for agents and webhooks changed on other pages.
  expect(webhookHandlers.refresh).toHaveBeenCalled();
  expect(within(card).getByText('Orchestrator wake')).toBeInTheDocument();
  expect(
    within(card).getByText(
      'Site · Every change, and when @Reviewer is mentioned or replied to anywhere · @Reviewer can’t reach Site · No deliveries yet',
    ),
  ).toBeInTheDocument();
  const empty = screen.getByRole('region', { name: 'Spare' });
  expect(within(empty).getByText('No webhooks')).toBeInTheDocument();

  fireEvent.click(within(card).getByRole('button', { name: 'Edit webhook Orchestrator wake' }));
  const form = await screen.findByRole('dialog', { name: 'Edit webhook' });
  expect(within(form).getByRole('combobox', { name: 'Sends' })).toHaveValue('project_and_mentions');
  expect(within(form).getByRole('alert')).toHaveTextContent('@Reviewer can’t reach Site');
});

test('adds a webhook already linked to the agent, in its workspace (THR-252)', async () => {
  const created = { ...hook, id: '0199a0a0-0000-7000-8000-0000000000d2', mentionAgentId: spare.id };
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: created });
  await showWithWebhooks(inventory());
  const card = screen.getByRole('region', { name: 'Spare' });
  fireEvent.click(within(card).getByRole('button', { name: 'Add a webhook for Spare' }));
  const form = await screen.findByRole('dialog', { name: 'Create webhook' });
  expect(within(form).queryByLabelText('Workspace')).toBeNull();
  // The agent is fixed, not a choice, so nothing in the form can drop the link.
  expect(within(form).getByRole('group', { name: 'Agent' })).toHaveTextContent('@Spare');
  expect(within(form).getByText(/Wakes @Spare, within its access/)).toBeInTheDocument();
  expect(within(form).queryByRole('combobox', { name: 'Agent' })).toBeNull();
  fireEvent.change(within(form).getByLabelText('Project'), { target: { value: site.id } });
  // A project's changes and the agent's mentions anywhere, unless told otherwise.
  expect(within(form).getByRole('combobox', { name: 'Sends' })).toHaveValue('project_and_mentions');
  fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Spare wake' } });
  fireEvent.change(within(form).getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).toMatchObject({
    workspaceId: workspace.id,
    projectId: site.id,
    mentionAgentId: spare.id,
    agentTrigger: 'project_and_mentions',
  });
  expect(webhookHandlers.added).toHaveBeenCalledWith(created);
});

test('links a webhook to an agent the list has not caught up with yet (THR-252)', async () => {
  const created = { ...hook, id: '0199a0a0-0000-7000-8000-0000000000d3', mentionAgentId: spare.id };
  api.createWebhook.mockResolvedValue({ secret: 'throw_whsec_x', webhook: created });
  const [listed] = inventory().workspaces;
  await showWithWebhooks(
    inventory({
      workspaces: [{ ...listed!, agents: listed!.agents.filter(({ id }) => id !== spare.id) }],
    }),
  );
  const card = screen.getByRole('region', { name: 'Spare' });
  fireEvent.click(within(card).getByRole('button', { name: 'Add a webhook for Spare' }));
  const form = await screen.findByRole('dialog', { name: 'Create webhook' });
  expect(within(form).getByRole('group', { name: 'Agent' })).toHaveTextContent('@Spare');
  fireEvent.change(within(form).getByLabelText('Project'), { target: { value: site.id } });
  fireEvent.change(within(form).getByRole('combobox', { name: 'Sends' }), {
    target: { value: 'mentions' },
  });
  fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Spare wake' } });
  fireEvent.change(within(form).getByLabelText('Receiver URL'), {
    target: { value: 'https://hooks.example.com/throw' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Create webhook' }));
  await waitFor(() => expect(api.createWebhook).toHaveBeenCalled());
  expect(api.createWebhook.mock.calls[0]![0]).toMatchObject({
    mentionAgentId: spare.id,
    agentTrigger: 'mentions',
  });
});

test('refreshes linked webhooks when an agent changes, and lists none from an older server (THR-252)', async () => {
  api.updateAgent.mockResolvedValue({ ...reviewer, paused: true });
  const card = await showWithWebhooks(inventory());
  webhookHandlers.refresh.mockClear();
  fireEvent.click(within(card).getByRole('switch', { name: 'Pause Reviewer' }));
  await waitFor(() => expect(webhookHandlers.refresh).toHaveBeenCalled());
  cleanup();

  const old = await showWithWebhooks(inventory({ mentionTargets: false }));
  expect(within(old).queryByText('Orchestrator wake')).toBeNull();
  expect(within(old).queryByText('No webhooks')).toBeNull();
});

test('shows what an agent changed about an agent, and puts it back (THR-332)', async () => {
  const renamed = {
    ...reviewer,
    agentChanges: [
      {
        id: '0199a0a0-0000-7000-8000-0000000000e1',
        agent: { id: reviewer.id, name: 'Reviewer' },
        viaTokenName: 'T3 Code laptop',
        fields: [
          { field: 'name', before: 'Critic', after: 'Reviewer' },
          { field: 'color', before: 'dark-blue', after: 'violet' },
          { field: 'icon', before: 'tag', after: null },
        ],
        createdAt: '2026-12-25T07:12:00.000Z',
      },
    ],
  };
  const card = await show([renamed, spare]);
  fireEvent.click(
    within(card).getByRole('button', { name: /^Reviewer changed name, color, icon · / }),
  );
  const item = within(card).getByRole('listitem');
  expect(item).toHaveTextContent('Name: CriticReviewer');
  expect(item).toHaveTextContent('Color: IndigoViolet');
  expect(item).toHaveTextContent('Icon: TagNone');
  api.updateAgent.mockResolvedValue({ ...reviewer, name: 'Critic' });
  fireEvent.click(within(item).getByRole('button', { name: /^Undo/ }));
  await screen.findByRole('region', { name: 'Critic' });
  expect(api.updateAgent).toHaveBeenCalledWith(reviewer.id, {
    name: 'Critic',
    color: 'dark-blue',
    icon: 'tag',
    undoes: renamed.agentChanges[0]!.id,
  });
});

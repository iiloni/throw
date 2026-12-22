import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcpTools } from '@throw/shared';
import { Hono } from 'hono';
import { uuidv7 } from 'uuidv7';
import { beforeEach, expect, test, vi } from 'vitest';
import { mcpEndpoint } from './http';
import { composeInstructions, composeSharedInstructions } from './instructions';
import { connectionAgent, listProjects, listWorkspaces, scopeProjects } from './read';
import { throwMcpServer } from './server';

vi.mock('../env', async (original) => ({
  env: {
    ...(await original<typeof import('../env')>()).env,
    BETTER_AUTH_URL: 'https://throw.example',
    NODE_ENV: 'test',
  },
}));
const actor = vi.hoisted(() => ({
  tokenId: 'token',
  userId: 'owner',
  workspaceId: 'workspace',
  viaTokenName: 'Agent',
  viaAgentId: 'agent',
  agentName: 'Agent',
  access: 'full' as const,
  projectIds: null,
}));
vi.mock('../lib/mcpTokens', () => ({ verifyMcpToken: async () => actor }));
vi.mock('./read', async (actual) => ({
  ...(await actual<typeof import('./read')>()),
  listProjects: vi.fn(),
  listWorkspaces: vi.fn(),
  connectionAgent: vi.fn(),
  scopeProjects: vi.fn(),
}));

const workspace = { id: uuidv7(), name: 'Studio', instructions: 'Never close a task yourself.' };
const project = {
  id: uuidv7(),
  name: 'Site',
  key: 'SITE',
  color: 'teal' as const,
  icon: null,
  position: 'a0',
  priorityNames: ['', '', '', '', ''],
  trashed: false,
  instructions: 'Branch from main.',
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(listWorkspaces).mockResolvedValue({ items: [workspace] });
  vi.mocked(listProjects).mockResolvedValue({ items: [project], nextCursor: null });
  vi.mocked(connectionAgent).mockResolvedValue(null);
  vi.mocked(scopeProjects).mockResolvedValue(null);
});

async function connect(instructions?: string) {
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'Test agent', version: '1.0.0' });
  await throwMcpServer(actor, instructions).connect(theirs);
  await client.connect(ours);
  return client;
}

function post(message: object) {
  return new Hono()
    .post(
      '/api/mcp',
      mcpEndpoint(
        () => '192.0.2.1',
        async (_c, next) => await next(),
      ),
    )
    .request('/api/mcp', {
      method: 'POST',
      headers: {
        Host: 'throw.example',
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...message }),
    });
}

test('orients a client, with the workspace’s instructions only when it has some', () => {
  const orientation = composeInstructions();
  expect(orientation).toContain('list_projects');
  expect(composeInstructions({ name: 'Studio', instructions: null })).toBe(orientation);
  const composed = composeInstructions(workspace);
  expect(composed.startsWith(orientation)).toBe(true);
  expect(composed).toContain('“Studio”');
  expect(composed.endsWith(workspace.instructions)).toBe(true);
});

test('layers the agent’s role after the workspace’s instructions', () => {
  const reviewer = {
    name: 'Reviewer',
    subtitle: 'Reviews PRs and specs',
    instructions: 'Request changes rather than editing.',
  };
  const composed = composeInstructions(workspace, reviewer);
  const workspaceAt = composed.indexOf(workspace.instructions);
  const roleAt = composed.indexOf(
    'This connection acts as the agent “Reviewer” (Reviews PRs and specs)',
  );
  expect(composed.startsWith(composeInstructions())).toBe(true);
  expect(workspaceAt).toBeGreaterThan(0);
  expect(roleAt).toBeGreaterThan(workspaceAt);
  expect(composed).toContain('@Reviewer');
  expect(
    composed.endsWith(
      'Role instructions for the agent “Reviewer”:\n\nRequest changes rather than editing.',
    ),
  ).toBe(true);
  // Without role instructions the agent is still named; without a workspace layer it follows
  // the orientation directly.
  const named = composeInstructions(
    { name: 'Studio', instructions: null },
    {
      ...reviewer,
      subtitle: null,
      instructions: null,
    },
  );
  expect(named).toBe(
    `${composeInstructions()}\n\nThis connection acts as the agent “Reviewer”. Comments mention you as @Reviewer, and get_task and list_changes mark them with mentionsYou, and replies others write to your comments with repliesToYou; list_changes({ since, mentionedOnly: true }) reads only those. Its role instructions add to the workspace’s.`,
  );
});

test('tells a limited agent its tier and projects, before its role instructions', () => {
  const reviewer = { name: 'Reviewer', subtitle: null, instructions: 'Only review.' };
  // Full access to every project says nothing more, as before tiers.
  expect(composeInstructions(workspace, reviewer, { access: 'full', projects: null })).toBe(
    composeInstructions(workspace, reviewer),
  );
  const limited = composeInstructions(workspace, reviewer, {
    access: 'read_comment',
    projects: [
      { key: 'SITE', name: 'Site' },
      { key: 'DOC', name: 'Docs' },
    ],
  });
  const accessAt = limited.indexOf('Access for the agent “Reviewer”: Read & comment');
  expect(accessAt).toBeGreaterThan(limited.indexOf('This connection acts as'));
  expect(accessAt).toBeLessThan(limited.indexOf('Role instructions for the agent'));
  expect(limited).toContain('only these projects: SITE (Site), DOC (Docs)');
  expect(
    composeInstructions(workspace, reviewer, {
      access: 'full',
      projects: [{ key: 'OLD', name: 'Old', trashed: true }],
    }),
  ).toContain('only these projects: OLD (Old, in the trash)');
  expect(limited).toContain('cannot create, edit, move');
  expect(limited).toContain('Only the people who use Throw can change its access or projects');
  expect(
    composeInstructions(workspace, reviewer, { access: 'contributor', projects: [] }),
  ).toContain('Contributor, in no projects');
  expect(
    composeInstructions(workspace, reviewer, { access: 'contributor', projects: null }),
  ).toContain('Contributor, in every project in this workspace');
});

test('initialize carries the workspace’s instructions, and other messages do not read them', async () => {
  const response = await post({
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Test agent', version: '1.0.0' },
    },
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    result: { instructions: composeInstructions(workspace) },
  });
  expect(scopeProjects).toHaveBeenCalledWith(actor);
  expect(listWorkspaces).toHaveBeenCalledWith(actor);
  expect(connectionAgent).toHaveBeenCalledWith(actor);

  const role = { name: 'Reviewer', subtitle: null, instructions: 'Only review.' };
  vi.mocked(connectionAgent).mockResolvedValue(role);
  const layered = await post({
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'Test agent', version: '1.0.0' },
    },
  });
  expect(await layered.json()).toMatchObject({
    result: { instructions: composeInstructions(workspace, role) },
  });

  vi.mocked(listWorkspaces).mockClear();
  vi.mocked(connectionAgent).mockClear();
  expect((await post({ method: 'tools/list' })).status).toBe(200);
  expect(listWorkspaces).not.toHaveBeenCalled();
  expect(connectionAgent).not.toHaveBeenCalled();
});

test('the discovery tools return both layers, and null when unset', async () => {
  const client = await connect('Start here.');
  expect(client.getInstructions()).toBe('Start here.');
  const read = async (name: 'list_workspaces' | 'list_projects') =>
    mcpTools[name].output.parse((await client.callTool({ name })).structuredContent).items[0];
  expect(await read('list_workspaces')).toEqual(workspace);
  expect(await read('list_projects')).toEqual(project);

  vi.mocked(listWorkspaces).mockResolvedValue({ items: [{ ...workspace, instructions: null }] });
  vi.mocked(listProjects).mockResolvedValue({
    items: [{ ...project, instructions: null }],
    nextCursor: null,
  });
  expect(await read('list_workspaces')).toEqual({ ...workspace, instructions: null });
  expect(await read('list_projects')).toEqual({ ...project, instructions: null });
  await client.close();
});

test('advertises link_github as an idempotent write that can read GitHub', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  const link = tools.find((tool) => tool.name === 'link_github');
  expect(link?.annotations).toMatchObject({
    readOnlyHint: false,
    idempotentHint: true,
    destructiveHint: false,
    openWorldHint: true,
  });
  expect(link?.inputSchema.required).toEqual(['task', 'url']);
  await client.close();
});

test('advertises instruction edits as idempotent writes with required before values', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  for (const name of ['update_workspace_instructions', 'update_agent_instructions']) {
    const tool = tools.find((tool) => tool.name === name);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: true,
      openWorldHint: false,
    });
    expect(tool?.inputSchema.required).toEqual(
      expect.arrayContaining(['operationId', 'before', 'after']),
    );
  }
  await client.close();
});

test('tells a shared token’s client to name its agent, with a short roster', () => {
  const projects = [
    { id: 'site', key: 'SITE', name: 'Site', trashed: false },
    { id: 'old', key: 'OLD', name: 'Old', trashed: true },
  ];
  const roster = [
    {
      id: 'lead',
      name: 'Lead',
      subtitle: 'Plans the work',
      paused: false,
      access: 'full' as const,
      projectIds: null,
    },
    {
      id: 'critic',
      name: 'Critic',
      subtitle: null,
      paused: true,
      access: 'read_comment' as const,
      projectIds: ['site', 'old', 'purged'],
    },
    {
      id: 'idle',
      name: 'Idle',
      subtitle: null,
      paused: false,
      access: 'contributor' as const,
      projectIds: [],
    },
  ];
  const composed = composeSharedInstructions(workspace, roster, 'lead', projects);
  expect(composed.startsWith(composeInstructions(workspace))).toBe(true);
  expect(composed).toContain(
    'pass asAgent with the agent’s name or id on every call, or leave it out to act as “Lead”, the default.',
  );
  expect(composed).toContain('Call list_agents to read each agent’s role instructions');
  expect(
    composed.endsWith(
      [
        'Agents this connection can act as:',
        '- “Lead” (Plans the work): Full access, in every project. The default.',
        '- “Critic”: Read & comment access, in only SITE (Site), OLD (Old, in the trash). Paused, so calls as it are refused until it is resumed.',
        '- “Idle”: Contributor access, in no projects.',
      ].join('\n'),
    ),
  ).toBe(true);
  // No default: every call names one. No agents: its tools are refused until it has one.
  const bare = composeSharedInstructions(undefined, roster, null, projects);
  expect(bare).toContain('name or id on every call. Comments');
  expect(bare).not.toContain('The default.');
  expect(composeSharedInstructions(undefined, [], null, [])).toContain(
    'This connection cannot act as any agent now',
  );
});

import { randomUUID } from 'node:crypto';
import { agentsResponseSchema } from '../packages/shared/src/agents';
import { mcpAgentTools, mcpTools } from '../packages/shared/src/mcp';
import {
  createMcpTokenResponseSchema,
  mcpTokensResponseSchema,
} from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  connectMcp,
  postMcp,
  shapeRows,
  signUp,
  waitForCommentsSync,
} from './helpers';

// Agents named apart from their tokens (THR-201, docs/data-model.md "Agent"): Settings → Agents
// gives one a role, a look and instructions, pauses it, moves its tokens and merges it, and its
// comments wear its name and color whichever token wrote them.

const connect = (token: string) => connectMcp(token, 'Throw agents test');

/** What an MCP client's next request gets: 200, or 403 while its agent is paused. */
async function initializeStatus(page: Page, token: string) {
  const response = await postMcp(page.request, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'Probe', version: '1.0.0' },
      },
    },
  });
  return response.status();
}

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const post = async (path: string, data: unknown) => {
    const response = await page.request.post(path, { headers: account.headers, data });
    expect(response.status(), await response.text()).toBe(201);
    return response;
  };
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Specs',
    key: 'AGT',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses: STARTER_STATUSES.map((status) => ({
      ...status,
      id: randomUUID(),
      position: 'a0',
      isDefault: true,
    })),
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    title: 'Review the spec',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  const created = await post('/api/mcp-tokens', {
    name: 'T3 Code laptop',
    workspaceId,
    agent: { name: 'Reviewer' },
  });
  const { token } = createMcpTokenResponseSchema.parse(await created.json());
  return { ...account, workspaceId, projectId, taskId, token };
}

/** Opens the fixture's task with its comments synced: their stream opens last. */
async function openTask(page: Page, f: Awaited<ReturnType<typeof fixture>>) {
  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board&task=${f.taskId}`);
  await waitForCommentsSync(page);
}

async function openAgents(page: Page, workspaceId: string) {
  await page.goto(`/w/${workspaceId}/agents`);
  await expect(page.getByRole('region', { name: 'Agents', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
}

test('an agent gets a role and look apart from its token, and pausing it refuses its client', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  const agent = await connect(f.token);
  const result = await agent.callTool({
    name: 'add_comment',
    arguments: { task: f.taskId, body: 'The spec reads well.' },
  });
  expect(result.isError).not.toBe(true);
  await agent.close();

  await openAgents(page, f.workspaceId);
  const reviewer = page.getByRole('region', { name: 'Reviewer' });
  await expect(reviewer.getByText('T3 Code laptop')).toBeVisible();
  await expect(reviewer.getByText(/^Token · Last used /)).toBeVisible();

  await reviewer.getByRole('button', { name: 'Edit Reviewer' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit Reviewer' });
  await edit.getByLabel('Role').fill('Reviews PRs and specs');
  await edit.getByRole('button', { name: 'Violet' }).click();
  await edit.getByRole('button', { name: 'Save' }).click();
  await expect(edit).toBeHidden();
  await expect(reviewer.getByText('Reviews PRs and specs')).toBeVisible();

  const instructions = reviewer.getByLabel('Role instructions');
  await instructions.fill('Request changes rather than editing.');
  await instructions.blur();
  // Saved on the server, not just let go of on the page, before the client reads them.
  await expect
    .poll(async () => {
      const response = await page.request.get(`/api/agents?workspaceId=${f.workspaceId}`, {
        headers: f.headers,
      });
      const { agents } = agentsResponseSchema.parse(await response.json());
      return agents.find(({ name }) => name === 'Reviewer')?.instructions;
    })
    .toBe('Request changes rather than editing.');

  // Paused, its client is refused without losing its token; resumed, it works again.
  const pause = reviewer.getByRole('switch', { name: 'Pause Reviewer' });
  await pause.click();
  await expect(pause).toBeChecked();
  await expect.poll(() => initializeStatus(page, f.token)).toBe(403);
  await pause.click();
  await expect(pause).not.toBeChecked();
  await expect.poll(() => initializeStatus(page, f.token)).toBe(200);

  // Its client is told its role on connecting, after the workspace's instructions.
  const again = await connect(f.token);
  expect(again.getInstructions()).toContain('This connection acts as the agent “Reviewer”');
  expect(again.getInstructions()).toMatch(/Request changes rather than editing\.$/);
  await again.close();

  // Its comment wears the agent's name and color in place of the person's, and its badge
  // names the token it came through: a hint for a mouse, spelled out by a tap.
  await openTask(page, f);
  const comment = page.getByRole('article', { name: 'Reviewer commented' });
  await expect(comment).toContainText('The spec reads well.', { timeout: APP_LOAD_TIMEOUT });
  await expect(comment).not.toContainText('You');
  const pill = comment.getByRole('button', { name: 'Reviewer', exact: true });
  await expect(pill).toHaveAttribute('data-color', 'violet');
  await expect(pill).toHaveAccessibleDescription('Via T3 Code laptop');
  if (isMobile) {
    await pill.click();
    await expect(comment.getByText('Via T3 Code laptop')).toBeVisible();
  } else {
    await pill.hover();
    await expect(page.getByRole('tooltip')).toContainText('Via T3 Code laptop');
  }
});

test('moves a token to another agent and merges agents, carrying comments and mentions', async ({
  page,
}) => {
  const f = await fixture(page);
  const agent = await connect(f.token);
  await agent.callTool({
    name: 'add_comment',
    arguments: { task: f.taskId, body: 'Checked the sync section.' },
  });
  await agent.close();

  await openAgents(page, f.workspaceId);
  await page.getByRole('button', { name: 'New agent' }).click();
  const create = page.getByRole('dialog', { name: 'New agent' });
  await create.getByLabel('Name', { exact: true }).fill('Code Reviewer');
  await create.getByRole('button', { name: 'Teal' }).click();
  await create.getByRole('button', { name: 'Create agent' }).click();
  await expect(create).toBeHidden();
  const target = page.getByRole('region', { name: 'Code Reviewer' });
  await expect(target.getByText('Nothing connected')).toBeVisible();

  const reviewer = page.getByRole('region', { name: 'Reviewer', exact: true });
  await reviewer.getByRole('button', { name: 'Move T3 Code laptop to another agent' }).click();
  const move = page.getByRole('dialog', { name: 'Move to another agent' });
  await expect(move.getByRole('combobox')).toHaveValue(/.+/);
  await move.getByRole('button', { name: 'Move' }).click();
  await expect(move).toBeHidden();
  await expect(target.getByText('T3 Code laptop')).toBeVisible();
  await expect(reviewer.getByText('Nothing connected')).toBeVisible();

  // Its comment stays with the agent that wrote it, until that agent is merged in.
  await reviewer.getByRole('button', { name: 'Merge into another agent' }).click();
  const merge = page.getByRole('dialog', { name: 'Merge Reviewer' });
  await expect(merge).toContainText('This cannot be undone.');
  await merge.getByRole('button', { name: 'Merge' }).click();
  await expect(merge).toBeHidden();
  await expect(reviewer).toHaveCount(0);

  await openTask(page, f);
  const comment = page.getByRole('article').filter({ hasText: 'Checked the sync section.' });
  await expect(comment.getByText('Code Reviewer', { exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  // The token's client now acts as the merged agent.
  const merged = await connect(f.token);
  const read = mcpTools.get_task.output.parse(
    (await merged.callTool({ name: 'get_task', arguments: { task: f.taskId } })).structuredContent,
  );
  expect(read.comments.items[0]).toMatchObject({
    agent: { name: 'Code Reviewer' },
    byYou: true,
  });
  await merged.close();
});

test('a token created in Settings acts as the agent chosen for it', async ({ page, isMobile }) => {
  const f = await fixture(page);
  await page.goto('/settings/mcp');
  if (isMobile) await expect(page.getByRole('region', { name: 'MCP tokens' })).toBeVisible();
  await page
    .getByRole('button', { name: 'Create token', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  const form = page.getByRole('dialog', { name: 'Create MCP token' });
  await form.getByLabel('Token name').fill('CI runner');
  const picker = form.getByLabel('Agent', { exact: true });
  await expect(picker.getByRole('option', { name: 'Reviewer' })).toBeAttached();
  await picker.selectOption({ label: 'Reviewer' });
  await expect(form.getByLabel('New agent’s name')).toHaveCount(0);
  await form.getByRole('button', { name: 'Create token' }).click();
  await page
    .getByRole('dialog', { name: 'Copy your token' })
    .getByRole('button', { name: 'Done' })
    .click();
  await expect(page.getByRole('button', { name: /^Change agents for .+: Reviewer$/ })).toHaveCount(
    2,
  );

  // Renaming a token names its machine; its agent keeps its name.
  await page.getByRole('button', { name: 'Rename CI runner' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename MCP token' });
  await rename.getByLabel('Token name').fill('CI runner 2');
  await rename.getByRole('button', { name: 'Rename token' }).click();
  await expect(rename).toBeHidden();
  await expect(page.getByRole('button', { name: /^Change agents for .+: Reviewer$/ })).toHaveCount(
    2,
  );

  await openAgents(page, f.workspaceId);
  const reviewer = page.getByRole('region', { name: 'Reviewer' });
  await expect(reviewer.getByText('T3 Code laptop')).toBeVisible();
  await expect(reviewer.getByText('CI runner 2')).toBeVisible();
});

test('a token shared by several agents is created, summarized and changed in place (THR-238)', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  const builder = await page.request.post('/api/agents', {
    headers: f.headers,
    data: { workspaceId: f.workspaceId, name: 'Builder' },
  });
  expect(builder.status(), await builder.text()).toBe(201);

  await page.goto('/settings/mcp');
  if (isMobile) await expect(page.getByRole('region', { name: 'MCP tokens' })).toBeVisible();
  await page
    .getByRole('button', { name: 'Create token', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  const form = page.getByRole('dialog', { name: 'Create MCP token' });
  await form.getByLabel('Token name').fill('Harness');
  await form.getByRole('button', { name: 'Selected', exact: true }).click();
  await expect(form.getByText(/give each agent its own token/)).toBeVisible();
  await expect(form.getByRole('button', { name: 'Create token' })).toBeDisabled();
  await form.getByRole('checkbox', { name: /Reviewer/ }).check();
  await form.getByRole('checkbox', { name: /Builder/ }).check();
  await form.getByLabel('Default agent').selectOption({ label: 'Builder' });
  await form.getByRole('button', { name: 'Create token' }).click();
  const reveal = page.getByRole('dialog', { name: 'Copy your token' });
  const token = await reveal.getByRole('textbox', { name: 'MCP token' }).inputValue();
  await reveal.getByRole('button', { name: 'Done' }).click();
  const badge = page.getByRole('button', { name: /^Change agents for Harness: / });
  await expect(badge).toHaveAccessibleName(
    'Change agents for Harness: 2 agents · Default: Builder',
  );

  // Its client acts as either, by name, and falls back on the default.
  const client = await connect(token);
  const listed = await client.callTool({ name: 'list_agents', arguments: {} });
  const roster = mcpAgentTools.list_agents.output.parse(listed.structuredContent);
  expect(roster.agents.map(({ name }) => name).sort()).toEqual(['Builder', 'Reviewer']);
  expect(roster.agents.find(({ id }) => id === roster.defaultAgentId)?.name).toBe('Builder');
  await client.close();

  // Changed in place: the same secret now acts as every agent and names one on each call.
  await badge.click();
  const change = page.getByRole('dialog', { name: 'Agents for Harness' });
  await expect(change.getByRole('checkbox', { name: /Builder/ })).toBeChecked();
  await change.getByRole('button', { name: 'All agents', exact: true }).click();
  await change.getByLabel('Default agent').selectOption({ label: 'None — require asAgent' });
  await change.getByRole('button', { name: 'Save' }).click();
  await expect(change).toBeHidden();
  await expect(badge).toHaveAccessibleName(
    'Change agents for Harness: All agents · asAgent required',
  );
  await page.reload();
  await expect(badge).toHaveAccessibleName(
    'Change agents for Harness: All agents · asAgent required',
    { timeout: APP_LOAD_TIMEOUT },
  );
  const again = await connect(token);
  const refused = await again.callTool({ name: 'list_projects', arguments: {} });
  expect(refused.isError).toBe(true);
  await again.close();

  // Settings → Agents lists it apart under each agent, and deleting one leaves it connected.
  await openAgents(page, f.workspaceId);
  const card = page.getByRole('region', { name: 'Builder' });
  await expect(card.getByText('Harness')).toBeVisible();
  await expect(card.getByText('Shared', { exact: true })).toBeVisible();
  await expect(
    card.getByText(/^Token · All agents · Not used yet|^Token · All agents · Last used/),
  ).toBeVisible();
  await expect(card.getByRole('button', { name: 'Move Harness to another agent' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Delete agent' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete Builder' });
  await expect(confirm).toContainText(
    '“Harness” is shared with other agents. It stays connected, but can no longer act as Builder.',
  );
  await confirm.getByRole('button', { name: 'Delete agent' }).click();
  // On desktop an open dialog hides the page behind it from roles, so wait for it to go first.
  await expect(confirm).toBeHidden();
  await expect(card).toBeHidden();
  const tokens = await page.request.get('/api/mcp-tokens', { headers: f.headers });
  const { tokens: listedTokens, agentGrants } = mcpTokensResponseSchema.parse(await tokens.json());
  const harness = listedTokens.find(({ name }) => name === 'Harness')!;
  expect(agentGrants.find(({ tokenId }) => tokenId === harness.id)).toMatchObject({
    agentScope: 'all',
    agentId: null,
  });
});

test('limits an agent to a tier and chosen projects, which its client follows (THR-215)', async ({
  page,
}) => {
  const f = await fixture(page);
  const docsId = randomUUID();
  const docsTask = randomUUID();
  for (const [path, data] of [
    [
      '/api/projects',
      {
        id: docsId,
        workspaceId: f.workspaceId,
        name: 'Docs',
        key: 'DOC',
        color: 'violet',
        icon: null,
        position: 'a1',
        statuses: STARTER_STATUSES.map((status) => ({
          ...status,
          id: randomUUID(),
          position: 'a0',
          isDefault: true,
        })),
      },
    ],
    [
      '/api/tasks',
      {
        id: docsTask,
        projectId: docsId,
        title: 'Write the guide',
        parentId: null,
        position: 'a0',
        description: null,
        descriptionVersion: null,
      },
    ],
  ] as const) {
    const response = await page.request.post(path, { headers: f.headers, data });
    expect(response.status(), await response.text()).toBe(201);
  }

  await openAgents(page, f.workspaceId);
  const reviewer = page.getByRole('region', { name: 'Reviewer' });
  await expect(reviewer.getByText('Full · All projects')).toBeVisible();
  await reviewer.getByRole('button', { name: 'Change access for Reviewer' }).click();
  const access = page.getByRole('dialog', { name: 'Access for Reviewer' });
  await access.getByRole('radio', { name: /^Read & comment/ }).check();
  await access.getByRole('radio', { name: /^Selected projects/ }).check();
  await access.getByRole('checkbox', { name: /Specs/ }).check();
  await expect(access.getByRole('checkbox', { name: /Docs/ })).not.toBeChecked();
  await access.getByRole('button', { name: 'Save' }).click();
  await expect(access).toBeHidden();
  await expect(reviewer.getByText('Read & comment · Specs')).toBeVisible();

  // Its client sees only Specs, may comment there, and is told why anything else is refused.
  const limited = await connect(f.token);
  expect(limited.getInstructions()).toContain(
    'Access for the agent “Reviewer”: Read & comment, in only these projects: AGT (Specs)',
  );
  const projects = mcpTools.list_projects.output.parse(
    (await limited.callTool({ name: 'list_projects', arguments: {} })).structuredContent,
  );
  expect(projects.items.map(({ key }) => key)).toEqual(['AGT']);
  expect(
    (await limited.callTool({ name: 'add_comment', arguments: { task: 'AGT-1', body: 'Read.' } }))
      .isError,
  ).not.toBe(true);
  const hidden = await limited.callTool({ name: 'get_task', arguments: { task: docsTask } });
  expect(hidden.isError).toBe(true);
  expect(JSON.stringify(hidden.content)).toContain('not found in the projects');
  const refused = await limited.callTool({
    name: 'create_task',
    arguments: { projectId: f.projectId, title: 'Not mine to make' },
  });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain('needs Contributor access');
  await limited.close();

  // Given every project and full access again, the same token can do both.
  await reviewer.getByRole('button', { name: 'Change access for Reviewer' }).click();
  await access.getByRole('radio', { name: /^Full/ }).check();
  await access.getByRole('radio', { name: /^All projects/ }).check();
  await access.getByRole('button', { name: 'Save' }).click();
  await expect(access).toBeHidden();
  await expect(reviewer.getByText('Full · All projects')).toBeVisible();
  const full = await connect(f.token);
  const made = await full.callTool({
    name: 'create_task',
    arguments: { projectId: docsId, title: 'Now mine to make' },
  });
  expect(made.isError).not.toBe(true);
  await full.close();
});

import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, type Page, test } from '@playwright/test';
import { type McpOutput, type McpToolName, mcpTools } from '../packages/shared/src/mcp';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

// Emoji reactions on comments (docs/data-model.md, "Comment reaction"): a person's from the
// task pane, and an agent's through MCP, shown apart.

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

async function connect(token: string) {
  const client = new Client({ name: 'Throw reactions test', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL('/api/mcp', test.info().project.use.baseURL), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      // All test accounts share the runner's IP. The server rejects a 429 before dispatch.
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        const seconds = Number(response.headers.get('Retry-After'));
        if (response.status !== 429 || !(seconds > 0 && seconds <= 60)) return response;
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
        return fetch(input, init);
      },
    }),
  );
  return client;
}

async function call<T extends McpToolName>(
  client: Client,
  name: T,
  args: Record<string, unknown>,
): Promise<McpOutput<T>> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  return mcpTools[name].output.parse(result.structuredContent) as McpOutput<T>;
}

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const commentId = randomUUID();
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Reactions',
    key: 'REA',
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
    title: 'Acknowledge me',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  await post('/api/comments', { id: commentId, taskId, body: body('Can someone look?') });
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  return { ...account, workspaceId, projectId, taskId, commentId, token };
}

test('people and agents react to a comment, and a tap toggles the person’s own', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  const agent = await connect(f.token);
  // The agent acknowledges the comment before the person opens the task.
  const added = await call(agent, 'add_comment_reaction', { commentId: f.commentId, emoji: '👀' });
  expect(added.outcome).toBe('added');

  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board&task=${f.taskId}`);
  const card = page.getByRole('article', { name: 'You commented' });
  await expect(card).toContainText('Can someone look?', { timeout: APP_LOAD_TIMEOUT });
  const eyes = card.getByRole('button', { name: /^Eyes, \d reactions?$/ });
  await expect(eyes).toHaveAccessibleName('Eyes, 1 reaction');
  await expect(eyes).toHaveAttribute('aria-pressed', 'false');

  // The person's tap joins the agent's reaction rather than replacing it.
  await eyes.click();
  await expect(eyes).toHaveAccessibleName('Eyes, 2 reactions');
  await expect(eyes).toHaveAttribute('aria-pressed', 'true');
  await expect
    .poll(async () => (await shapeRows(page.request, 'comment-reactions', f.headers)).length)
    .toBe(2);
  await eyes.click();
  await expect(eyes).toHaveAccessibleName('Eyes, 1 reaction');
  await expect(eyes).toHaveAttribute('aria-pressed', 'false');

  await card.getByRole('button', { name: 'Add reaction', exact: true }).click();
  if (isMobile) {
    // A finger has no hover, so the picker in place also says who reacted.
    await expect(card.getByRole('list', { name: 'Who reacted' })).toContainText(
      'via Throw Orchestrator',
    );
    await card.getByRole('button', { name: 'Party', exact: true }).click();
  } else {
    await page
      .getByRole('dialog', { name: 'Add reaction' })
      .getByRole('button', { name: 'Party' })
      .click();
    await eyes.hover();
    await expect(page.getByRole('tooltip')).toContainText(
      'Reacted with 👀: via Throw Orchestrator',
    );
  }
  const party = card.getByRole('button', { name: 'Party, 1 reaction' });
  await expect(party).toHaveAttribute('aria-pressed', 'true');

  // The agent sees both, its own marked, and takes its reaction back.
  // Once the person's write reaches the server.
  await expect
    .poll(
      async () => (await call(agent, 'get_task', { task: f.taskId })).comments.items[0]!.reactions,
    )
    .toEqual([
      expect.objectContaining({ emoji: '👀', count: 1, byYou: true }),
      expect.objectContaining({ emoji: '🎉', count: 1, byYou: false }),
    ]);
  expect(
    await call(agent, 'remove_comment_reaction', { commentId: f.commentId, emoji: '👀' }),
  ).toMatchObject({ outcome: 'removed' });
  await expect(eyes).toHaveCount(0);
  await expect(party).toBeVisible();
  await agent.close();
});

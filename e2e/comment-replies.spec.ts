import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, type Page, test } from '@playwright/test';
import { type McpOutput, type McpToolName, mcpTools } from '../packages/shared/src/mcp';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

// Replies and @mentions in comments (docs/data-model.md, "Comment" and "Mentions"): a person
// answers an agent's comment and names it, the agent reads both through MCP and names the
// person back, and a rename carries through to every mention.

async function connect(token: string) {
  const client = new Client({ name: 'Throw replies test', version: '1.0.0' });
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

async function rename(page: Page, headers: Record<string, string>, name: string) {
  const response = await page.request.post('/api/auth/update-user', {
    headers: { ...headers, Origin: new URL(test.info().project.use.baseURL!).origin },
    data: { name },
  });
  expect(response.ok(), await response.text()).toBe(true);
}

async function fixture(page: Page) {
  const account = await signUp(page);
  await rename(page, account.headers, 'Robin');
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Replies',
    key: 'REP',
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
    title: 'Talk it over',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  return { ...account, workspaceId, projectId, taskId, token };
}

test('a person replies to an agent and mentions it, and the agent reads both', async ({ page }) => {
  const f = await fixture(page);
  const agent = await connect(f.token);
  const asked = await call(agent, 'add_comment', {
    task: f.taskId,
    body: 'Should the outbox retry forever?',
  });
  // Something later, so the jump back has somewhere to go from.
  for (const text of ['Also checked the shapes.', 'And the persistence layer.'])
    await call(agent, 'add_comment', { task: f.taskId, body: text });

  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board&task=${f.taskId}`);
  const questionItem = page.locator(`[id="history-${asked.commentId}"]`).first();
  const question = questionItem.getByRole('article');
  await expect(question).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const composer = page.getByRole('region', { name: 'Comment editor' });

  // A reply left with nothing written does not outlive its composer: a later comment
  // starts plain.
  await question.hover();
  await question.getByRole('button', { name: 'Reply' }).click();
  await expect(composer).toContainText('Replying to Throw Orchestrator');
  await page.reload();
  await expect(question).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('button', { name: 'Write a comment…' }).first().click();
  await expect(composer.locator('[contenteditable="true"]')).toBeFocused();
  await expect(composer).not.toContainText('Replying to');
  await composer.getByRole('button', { name: 'Cancel' }).click();

  await question.hover();
  await question.getByRole('button', { name: 'Reply' }).click();
  await expect(composer).toContainText(
    'Replying to Throw Orchestrator · Should the outbox retry forever?',
  );
  const editor = composer.locator('[contenteditable="true"]');
  await expect(editor).toBeFocused();
  await page.keyboard.type('No, back off. @orch');
  const menu = page.getByRole('listbox', { name: 'Mention' });
  await expect(menu.getByRole('option')).toHaveText(['Throw OrchestratorAgent']);
  await page.keyboard.press('Enter');
  await expect(menu).toBeHidden();
  await page.keyboard.type('can you take it?');
  await expect(editor).toHaveText('No, back off. @Throw Orchestrator can you take it?');
  await expect(editor.locator('.mention')).toHaveText('@Throw Orchestrator');
  await composer.getByRole('button', { name: 'Send' }).click();

  const answer = page.getByRole('article').filter({ hasText: 'No, back off.' });
  await expect(answer.locator('.mention')).toHaveText('@Throw Orchestrator');
  const quote = answer.getByRole('button', { name: /^Reply to Throw Orchestrator:/ });
  await expect(quote).toContainText('Should the outbox retry forever?');
  await expect(page.getByRole('region', { name: 'Comment editor' })).toHaveCount(0);

  // The quote goes back to the comment it answers.
  await quote.click();
  await expect(questionItem).toBeFocused();
  await expect(question).toBeInViewport();

  // The agent finds the reply addressed to it, once the device's write reaches the server.
  await expect
    .poll(async () => {
      const [latest] = (await call(agent, 'get_task', { task: f.taskId })).comments.items;
      return (
        latest && {
          replyToId: latest.replyToId,
          excerpt: latest.replyTo?.excerpt,
          mentions: latest.mentions,
          mentionsYou: latest.mentionsYou,
        }
      );
    })
    .toEqual({
      replyToId: asked.commentId,
      excerpt: 'Should the outbox retry forever?',
      mentions: [{ kind: 'agent', id: expect.any(String), name: 'Throw Orchestrator' }],
      mentionsYou: true,
    });

  // An agent's reply shows its quote too, and its `@Name` names the person it means.
  await call(agent, 'add_comment', {
    task: f.taskId,
    body: 'Taking it, @Robin.',
    replyToId: (await call(agent, 'get_task', { task: f.taskId })).comments.items[0]!.id,
  });
  const taken = page.getByRole('article').filter({ hasText: 'Taking it' });
  await expect(taken.getByRole('button', { name: /^Reply to You: No, back off/ })).toBeVisible();
  const you = taken.locator('.mention');
  await expect(you).toHaveText('@Robin');
  await expect(you).toHaveAttribute('data-self', '');
  // A mention is stored as a link, but goes nowhere.
  const popups: unknown[] = [];
  page.on('popup', (popup) => popups.push(popup));
  const address = page.url();
  await you.click();
  await expect(taken).toBeVisible();
  expect(page.url()).toBe(address);
  expect(popups).toEqual([]);

  // A mention keeps who it names: after a rename it reads as their name now, everywhere.
  await rename(page, f.headers, 'Robin Lee');
  await page.reload();
  await expect(you).toHaveText('@Robin Lee', { timeout: APP_LOAD_TIMEOUT });
  const [latest] = (await call(agent, 'get_task', { task: f.taskId })).comments.items;
  expect(latest!.body.markdown).toBe('Taking it, @Robin Lee.');
  expect(latest!.mentions).toEqual([{ kind: 'person', id: f.user.id, name: 'Robin Lee' }]);
  await agent.close();
});

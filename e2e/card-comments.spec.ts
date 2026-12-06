import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { expect, type Page, test } from '@playwright/test';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

// A board card's comment mark (spec, "Cards"): the count once a task has a comment, marked new
// when someone else or an agent comments, and quiet again once the task's comments are read.

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

async function connect(token: string) {
  const client = new Client({ name: 'Throw card comments test', version: '1.0.0' });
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

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const statuses = STARTER_STATUSES.map((status) => ({
    ...status,
    id: randomUUID(),
    position: 'a0',
    isDefault: true,
  }));
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers: account.headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Comments',
    key: 'CMT',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses,
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    title: 'Talk it through',
    statusId: statuses.find((status) => status.category === 'active')!.id,
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  await post('/api/tasks', {
    id: randomUUID(),
    projectId,
    title: 'Nothing said',
    statusId: statuses.find((status) => status.category === 'active')!.id,
    parentId: null,
    position: 'a1',
    description: null,
    descriptionVersion: null,
  });
  await post('/api/comments', { id: randomUUID(), taskId, body: body('A note to self') });
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  return { workspaceId, projectId, taskId, token };
}

test('a card counts its comments, marks an agent’s as new and clears once read', async ({
  page,
}) => {
  const f = await fixture(page);
  const boardUrl = `/w/${f.workspaceId}/p/${f.projectId}?view=board`;
  await page.goto(boardUrl);
  const card = page.getByRole('article', { name: 'CMT-1 Talk it through' });
  const mark = card.locator('[data-comment-mark]');
  // The person's own comment, from before this device kept a record, is not news.
  await expect(mark).toHaveAccessibleName('1 comment', { timeout: APP_LOAD_TIMEOUT });
  await expect(mark).toHaveAttribute('data-comment-mark', 'read');
  await expect(
    page.getByRole('article', { name: 'CMT-2 Nothing said' }).locator('[data-comment-mark]'),
  ).toHaveCount(0);

  // An agent comments through the person's own token: it syncs in and is marked new.
  const agent = await connect(f.token);
  const result = await agent.callTool({
    name: 'add_comment',
    arguments: { task: 'CMT-1', body: 'Picked this up.' },
  });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  await expect(mark).toHaveAccessibleName('2 comments, 1 new');
  await expect(mark).toHaveAttribute('data-comment-mark', 'unread');

  // Opening the task shows its comments, which reads them.
  await card.click();
  await expect(page.getByText('Picked this up.')).toBeVisible();
  await page.goto(boardUrl);
  await expect(mark).toHaveAccessibleName('2 comments', { timeout: APP_LOAD_TIMEOUT });
  await expect(mark).toHaveAttribute('data-comment-mark', 'read');
  await agent.close();
});

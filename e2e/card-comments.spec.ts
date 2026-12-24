import { randomUUID } from 'node:crypto';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { type Browser, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, shapeRows, signUp, waitForCommentsSync } from './helpers';

// A board card's comment mark (spec, "Cards"): the count once a task has a comment, marked new
// when someone else or an agent comments, and quiet again once the task's comments are read.

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

function connect(token: string) {
  return connectMcp(token, 'Throw card comments test');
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
  return { workspaceId, projectId, taskId, token, userId: account.user.id };
}

/** Opens the fixture's board with its comments synced: their stream opens last. */
async function openBoard(page: Page, f: Awaited<ReturnType<typeof fixture>>) {
  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board`);
  await waitForCommentsSync(page);
}

test('a card counts its comments, marks an agent’s as new and clears once read', async ({
  page,
}) => {
  const f = await fixture(page);
  await openBoard(page, f);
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
  await openBoard(page, f);
  await expect(mark).toHaveAccessibleName('2 comments', { timeout: APP_LOAD_TIMEOUT });
  await expect(mark).toHaveAttribute('data-comment-mark', 'read');
  await agent.close();
});

/** The same account on another device: its login, without this device's own read record. */
async function anotherDevice(page: Page, browser: Browser, keep = false) {
  const storageState = await page.context().storageState();
  if (!keep)
    for (const origin of storageState.origins)
      origin.localStorage = origin.localStorage.filter(
        (item) => !item.name.startsWith('throw-comments-seen'),
      );
  return browser.newContext({ storageState, viewport: page.viewportSize()! });
}

async function agentComments(token: string, text: string) {
  const agent = await connect(token);
  const result = await agent.callTool({
    name: 'add_comment',
    arguments: { task: 'CMT-1', body: text },
  });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  await agent.close();
}

test('reading a task’s comments on one device quiets its card on the account’s others', async ({
  page,
  browser,
}) => {
  const f = await fixture(page);
  const markOn = (on: Page) =>
    on.getByRole('article', { name: 'CMT-1 Talk it through' }).locator('[data-comment-mark]');
  await openBoard(page, f);
  await expect(markOn(page)).toHaveAccessibleName('1 comment', { timeout: APP_LOAD_TIMEOUT });
  // The second device starts its own record from before the agent's comment, so the person's
  // older comment stays quiet there too.
  const context = await anotherDevice(page, browser, true);
  try {
    const other = await context.newPage();
    await openBoard(other, f);
    await expect(markOn(other)).toHaveAccessibleName('1 comment', { timeout: APP_LOAD_TIMEOUT });

    await agentComments(f.token, 'Picked this up.');
    await expect(markOn(page)).toHaveAccessibleName('2 comments, 1 new');
    await expect(markOn(other)).toHaveAccessibleName('2 comments, 1 new');

    // Reading them on the other device syncs back here without a reload.
    await markOn(other).click();
    await expect(other.getByText('Picked this up.')).toBeVisible();
    await expect(markOn(page)).toHaveAccessibleName('2 comments');
    await expect(markOn(page)).toHaveAttribute('data-comment-mark', 'read');
  } finally {
    await context.close();
  }
});

test('a new device lights up nothing old, and an upgraded one shares what it read', async ({
  page,
  browser,
}) => {
  const f = await fixture(page);
  const markOn = (on: Page) =>
    on.getByRole('article', { name: 'CMT-1 Talk it through' }).locator('[data-comment-mark]');
  await agentComments(f.token, 'Before either device.');
  const key = `throw-comments-seen:${new URL(page.url()).origin}:${f.userId}`;
  /** A device of the account whose own record, until it has one, is `record`. */
  async function device(record: unknown) {
    const context = await anotherDevice(page, browser);
    const opened = await context.newPage();
    await opened.addInitScript(
      ([key, record]) => {
        if (record !== null && !localStorage.getItem(key!))
          localStorage.setItem(key!, JSON.stringify(record));
      },
      [key, record] as const,
    );
    return { context, page: opened };
  }

  // A device whose reading began long ago, before the agent's comment: it is new there.
  const old = await device({ since: 0, tasks: {} });
  // A device that read the task before its server kept read state: only its record knows.
  const upgraded = await device({ since: 0, tasks: { [f.taskId]: Date.now() } });
  // A brand-new device, which starts its record from now.
  const fresh = await device(null);
  const syncedKey = `throw-comments-seen-synced:${new URL(page.url()).origin}:${f.userId}`;
  const upload = Promise.withResolvers<void>();
  await upgraded.page.route('**/api/comment-reads', async (route) => {
    await upload.promise;
    await route.continue();
  });
  try {
    await openBoard(old.page, f);
    await expect(markOn(old.page)).toHaveAccessibleName('2 comments, 1 new', {
      timeout: APP_LOAD_TIMEOUT,
    });
    await openBoard(fresh.page, f);
    await expect(markOn(fresh.page)).toHaveAccessibleName('2 comments', {
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(markOn(fresh.page)).toHaveAttribute('data-comment-mark', 'read');

    // Opening a board on the upgraded device shares its earlier read with the others.
    const requested = upgraded.page.waitForRequest('**/api/comment-reads', {
      timeout: 2 * APP_LOAD_TIMEOUT,
    });
    await openBoard(upgraded.page, f);
    await expect(markOn(upgraded.page)).toHaveAccessibleName('2 comments', {
      timeout: APP_LOAD_TIMEOUT,
    });
    await requested;
    const shared = () => upgraded.page.evaluate((key) => localStorage.getItem(key), syncedKey);
    expect(await shared()).toBeNull();
    upload.resolve();
    await expect(markOn(old.page)).toHaveAccessibleName('2 comments');
    await expect.poll(shared).toBe('true');
  } finally {
    upload.resolve();
    for (const { context } of [old, upgraded, fresh]) await context.close();
  }
});

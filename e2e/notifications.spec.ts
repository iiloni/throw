import { randomUUID } from 'node:crypto';
import { createMcpTokenResponseSchema } from '../packages/shared/src/mcpTokens';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, connectMcp, shapeRows, signUp, waitForCommentsSync } from './helpers';

// Activity notifications in the app (ADR 0023, THR-265): opening a task reads its activity,
// catching up reads a workspace through the outbox, and Settings → Notifications chooses what
// counts. An agent writing through the person's own token is someone else's activity.

async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskIds = [randomUUID(), randomUUID()];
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
    name: 'Inbox',
    key: 'INB',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses,
  });
  for (const [index, title] of ['Answer the agent', 'Second thread'].entries())
    await post('/api/tasks', {
      id: taskIds[index],
      projectId,
      title,
      statusId: statuses.find((status) => status.category === 'active')!.id,
      parentId: null,
      position: `a${index}`,
      description: null,
      descriptionVersion: null,
    });
  const tokenResponse = await page.request.post('/api/mcp-tokens', {
    headers: account.headers,
    data: { name: 'Throw Orchestrator', workspaceId },
  });
  expect(tokenResponse.status()).toBe(201);
  const { token } = createMcpTokenResponseSchema.parse(await tokenResponse.json());
  const notifications = () => shapeRows(page.request, 'notifications', account.headers);
  const unread = async () =>
    (await notifications())
      .filter(
        (row) =>
          row.read_at === null ||
          Date.parse(String(row.last_event_at)) > Date.parse(String(row.read_at)),
      )
      .map((row) => row.task_id)
      .sort();
  return { account, workspaceId, projectId, taskIds, token, notifications, unread };
}

async function agentComments(token: string, task: string, text: string) {
  const agent = await connectMcp(token, 'Throw notifications test');
  const result = await agent.callTool({ name: 'add_comment', arguments: { task, body: text } });
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  await agent.close();
}

test('opening a task reads its activity notification', async ({ page }) => {
  const f = await fixture(page);
  await agentComments(f.token, 'INB-1', 'Picked this up.');
  await agentComments(f.token, 'INB-2', 'And this one.');
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([...f.taskIds].sort());

  await page.goto(`/w/${f.workspaceId}/p/${f.projectId}?view=board`);
  const card = page.getByRole('article', { name: 'INB-1 Answer the agent', exact: true });
  await expect(card).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // Wait for the device to hold the notification before opening the task.
  await expect
    .poll(
      () =>
        page.evaluate(async (id) => {
          const { notificationsCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          return notificationsCollection.has(id);
        }, f.taskIds[0]),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
  // Its comment comes by another stream, which opens later.
  await waitForCommentsSync(page);
  await card.click();
  await expect(page.getByText('Picked this up.')).toBeVisible();
  // Only the opened task is read; the other stays unread.
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([f.taskIds[1]]);
});

test('catching up reads a workspace through the outbox, and its comments once chosen', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox and the server rule do not change with the layout');
  const f = await fixture(page);
  const patch = await page.request.patch('/api/notifications/settings', {
    headers: f.account.headers,
    data: { markCommentsReadOnNotificationRead: true },
  });
  expect(patch.ok()).toBeTruthy();
  await agentComments(f.token, 'INB-1', 'First.');
  await agentComments(f.token, 'INB-2', 'Second.');
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);

  // The device learns the settings and holds both rows, then catches the workspace up.
  await page.goto('/settings/notifications');
  await expect(page.getByRole('switch', { name: 'Also mark comments read' })).toBeChecked({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect
    .poll(
      () =>
        page.evaluate(async (workspaceId) => {
          const { notificationsCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          return [...notificationsCollection.values()].filter(
            (row) => row.workspaceId === workspaceId && row.readAt === null,
          ).length;
        }, f.workspaceId),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(2);
  await page.evaluate(async (workspaceId) => {
    const { markAllNotificationsRead } = await import(
      /* @vite-ignore */ '/src/lib/notificationsState.ts'
    );
    markAllNotificationsRead(workspaceId);
  }, f.workspaceId);
  await expect.poll(f.unread, { timeout: APP_LOAD_TIMEOUT }).toEqual([]);
  // The server read their comments with them, through the same instant.
  const rows = await f.notifications();
  await expect
    .poll(
      async () =>
        (await shapeRows(page.request, 'comment-reads', f.account.headers))
          .map((row) => [row.task_id, row.read_at])
          .sort(),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toEqual(rows.map((row) => [row.task_id, row.read_at]).sort());
});

test('Settings → Notifications chooses which activity counts and mutes projects', async ({
  page,
}) => {
  const f = await fixture(page);
  const settings = async () =>
    (await page.request.get('/api/notifications/settings', { headers: f.account.headers })).json();
  await page.goto('/settings/notifications');
  const newTasks = page.getByRole('switch', { name: 'New tasks', exact: true });
  await expect(newTasks).not.toBeChecked({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByRole('switch', { name: 'Mentions and replies' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'New comments' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Status changes' })).toBeChecked();
  await expect(page.getByRole('switch', { name: 'Also mark comments read' })).not.toBeChecked();

  await newTasks.click();
  await page.getByRole('switch', { name: 'Status changes' }).click();
  await expect
    .poll(settings, { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ newTasks: true, statusChanges: false });

  const project = page.getByRole('switch', { name: 'Activity from Inbox' });
  await expect(project).toBeChecked();
  await project.click();
  await expect(project).not.toBeChecked();
  await expect
    .poll(settings, { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ mutedProjectIds: [f.projectId] });

  // A muted project's activity notifies no one, mentions included.
  await agentComments(f.token, 'INB-1', 'Nobody hears this.');
  await page.getByRole('switch', { name: 'Also mark comments read' }).click();
  await expect
    .poll(settings, { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ markCommentsReadOnNotificationRead: true });
  expect(await f.notifications()).toEqual([]);

  // The choices come back from the server after a reload.
  await page.reload();
  await expect(page.getByRole('switch', { name: 'New tasks', exact: true })).toBeChecked({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('switch', { name: 'Activity from Inbox' })).not.toBeChecked();
});

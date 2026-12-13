import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Locator, type Page, test } from '@playwright/test';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import {
  webhookQuietModeSchema,
  webhookSecretResponseSchema,
  webhooksResponseSchema,
} from '../packages/shared/src/webhooks';
import { APP_LOAD_TIMEOUT, createAccount, signUp } from './helpers';
import { startReceiver } from './webhook-helpers';

type Account = Awaited<ReturnType<typeof createAccount>>;

/** An account's workspace, with one project of starter statuses. */
async function workspaceWithProject(request: APIRequestContext, account: Account) {
  const inventory = await request.get('/api/webhooks', { headers: account.headers });
  const workspaceId = webhooksResponseSchema.parse(await inventory.json()).workspaces[0]!.id;
  const statuses = STARTER_STATUSES.map((status) => ({
    ...status,
    id: randomUUID(),
    position: 'a0',
    isDefault: true,
  }));
  const projectId = randomUUID();
  const created = await request.post('/api/projects', {
    headers: account.headers,
    data: {
      id: projectId,
      workspaceId,
      name: 'Quiet',
      key: 'QUI',
      color: 'teal',
      icon: null,
      position: 'a0',
      statuses,
    },
  });
  expect(created.status()).toBe(201);
  const statusId = statuses.find((status) => status.category === 'backlog')!.id;
  return { workspaceId, projectId, statusId };
}

async function setUp(page: Page) {
  const account = await signUp(page);
  const { request } = page;
  return { account, request, ...(await workspaceWithProject(request, account)) };
}

async function createTask(
  request: APIRequestContext,
  account: Account,
  projectId: string,
  statusId: string,
  title: string,
) {
  const id = randomUUID();
  const response = await request.post('/api/tasks', {
    headers: account.headers,
    data: {
      id,
      projectId,
      title,
      description: null,
      descriptionVersion: null,
      position: 'a0',
      parentId: null,
      statusId,
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  return id;
}

async function changeTask(
  request: APIRequestContext,
  account: Account,
  id: string,
  changes: Record<string, unknown>,
) {
  const response = await request.patch(`/api/tasks/${id}`, {
    headers: account.headers,
    data: { changeId: randomUUID(), changes },
  });
  expect(response.status(), await response.text()).toBe(200);
}

/** The rail's toggle on a desktop; the switcher's on a phone, opened from the title. */
async function quietModeControl(page: Page, isMobile: boolean) {
  if (!isMobile) return page.getByRole('button', { name: 'Quiet mode', exact: true });
  const dialog = page.getByRole('dialog', { name: 'Projects' });
  if (!(await dialog.isVisible()))
    await page.getByRole('button', { name: 'Switch project or workspace' }).click();
  return dialog.getByRole('button', { name: 'Quiet mode', exact: true });
}

/**
 * What ending quiet mode sends, as the rail's hover card and the switcher's Queued webhooks view
 * tell it: the batch's net changes, not the blank task it holds back.
 */
async function expectQueuedBatch(preview: Locator) {
  await expect(preview).toContainText('2 deliveries send when you turn it off.');
  const tiles = preview.getByRole('region', { name: 'Agent' }).getByRole('listitem');
  // Keyed, and told as their History tabs tell it; the blank task is not among them.
  await expect(tiles).toHaveCount(2);
  await expect(tiles.filter({ hasText: 'Pack' })).toContainText('Created');
  await expect(tiles.filter({ hasText: 'Pack' })).toContainText('Title');
  await expect(tiles.filter({ hasNotText: 'Pack' })).toHaveText(/^\S+-\d+\s*Created/);
}

/** Presses the toggle and waits for the server to take it: the control flips before it does. */
async function toggleQuietMode(page: Page, control: Locator) {
  const saved = page.waitForResponse(
    (response) =>
      response.url().includes('/api/webhooks/quiet-mode') && response.request().method() === 'PUT',
  );
  await control.click();
  expect((await saved).status()).toBe(200);
}

test('quiet mode holds webhooks, folds the batch and sends its net effect when turned off', async ({
  page,
  isMobile,
}) => {
  test.setTimeout(90_000);
  const { account, request, workspaceId, projectId, statusId } = await setUp(page);
  const receiver = await startReceiver();
  const about = (taskId: string) =>
    receiver.received.filter(({ payload }) => payload.taskId === taskId);
  let bystander: Account | undefined;
  let elsewhere: Awaited<ReturnType<typeof workspaceWithProject>> | undefined;
  // Another account's webhook, which quiet mode leaves alone. Once its notice of a change made
  // after the batch arrives, the worker has had its chance at everything due before it.
  const sentinel = async () => {
    const id = await createTask(
      request,
      bystander!,
      elsewhere!.projectId,
      elsewhere!.statusId,
      'Sentinel',
    );
    await receiver.next(({ payload }) => payload.taskId === id);
  };
  try {
    bystander = await createAccount(request);
    elsewhere = await workspaceWithProject(request, bystander);
    expect(
      (
        await request.post('/api/webhooks', {
          headers: bystander.headers,
          data: { workspaceId: elsewhere.workspaceId, name: 'Bystander', url: receiver.url() },
        })
      ).status(),
    ).toBe(201);
    // Nothing to pause yet: the toggle is not offered.
    const answered = page.waitForResponse((response) =>
      response.url().includes('/api/webhooks/quiet-mode'),
    );
    await page.goto(`/w/${workspaceId}/p/${projectId}`);
    expect((await answered).status()).toBe(200);
    if (isMobile) {
      await page
        .getByRole('button', { name: 'Switch project or workspace' })
        .click({ timeout: APP_LOAD_TIMEOUT });
      await expect(page.getByRole('dialog', { name: 'Projects' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Quiet mode', exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');
    } else {
      await expect(page.locator('[data-rail]')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
      await expect(page.getByRole('button', { name: 'Quiet mode', exact: true })).toHaveCount(0);
    }

    // No window: every change would be sent at once.
    const hook = await request.post('/api/webhooks', {
      headers: account.headers,
      data: { workspaceId, name: 'Agent', url: receiver.url() },
    });
    expect(hook.status()).toBe(201);
    webhookSecretResponseSchema.parse(await hook.json());
    await page.reload();

    const control = await quietModeControl(page, isMobile);
    await expect(control).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(control).toHaveAttribute('aria-pressed', 'false');
    await toggleQuietMode(page, control);
    await expect(control).toHaveAttribute('aria-pressed', 'true');
    const state = await request.get(`/api/webhooks/quiet-mode?workspaceId=${workspaceId}`, {
      headers: account.headers,
    });
    expect(webhookQuietModeSchema.parse(await state.json()).quiet).toBe(true);

    // A batch: a new task named, and an edit made and undone on another.
    const named = await createTask(request, account, projectId, statusId, 'New task');
    await changeTask(request, account, named, { title: { before: 'New task', after: 'Pack' } });
    await changeTask(request, account, named, { priority: { before: 3, after: 1 } });
    const touched = await createTask(request, account, projectId, statusId, 'Label boxes');
    // Created before quiet mode ends, so it is part of the batch; then its edit is undone.
    await changeTask(request, account, touched, { priority: { before: 3, after: 2 } });
    await changeTask(request, account, touched, { priority: { before: 2, after: 3 } });
    // A blank `+` stays held, before and after quiet mode.
    const blank = await createTask(request, account, projectId, statusId, 'New task');
    await sentinel();
    for (const id of [named, touched, blank])
      expect(about(id), 'sent while quiet mode was on').toEqual([]);

    if (isMobile) {
      // The title keeps the reminder once the switcher is closed.
      await page.keyboard.press('Escape');
      await expect(page.locator('[data-quiet-mode-mark]')).toBeVisible();
    }
    const again = await quietModeControl(page, isMobile);
    if (isMobile) {
      // The button beside the toggle opens what waits in the switcher (THR-271), and Back
      // returns to the projects.
      const switcher = page.getByRole('dialog', { name: 'Projects' });
      await switcher.getByRole('button', { name: 'Queued webhooks' }).click();
      const queued = page.getByRole('dialog', { name: 'Queued webhooks' });
      await expect(queued).toContainText('Quiet mode on');
      await expectQueuedBatch(queued);
      await queued.getByRole('button', { name: 'Projects', exact: true }).click();
      await expect(switcher).toBeVisible();
      // Escape steps back too, before it closes the switcher.
      await switcher.getByRole('button', { name: 'Queued webhooks' }).click();
      await expect(queued).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(switcher).toBeVisible();
    } else {
      // Resting on the toggle previews what ending it sends (THR-253). As a hint, the card waits
      // for the pointer to come back after the press that turned it on.
      await page.mouse.move(700, 300);
      await again.hover();
      await expectQueuedBatch(page.getByRole('tooltip').filter({ hasText: 'Quiet mode on' }));
    }
    await toggleQuietMode(page, again);
    await expect(again).toHaveAttribute('aria-pressed', 'false');

    const sent = await receiver.next(({ payload }) => payload.taskId === named);
    expect(sent.payload.event).toBe('task.created');
    expect(sent.payload.changedFields?.sort()).toEqual(['priority', 'statusId', 'title']);
    const other = await receiver.next(({ payload }) => payload.taskId === touched);
    expect(other.payload.event).toBe('task.created');
    // One notice per task: the batch folded, and the blank task says nothing yet.
    await sentinel();
    expect(about(named)).toHaveLength(1);
    expect(about(touched)).toHaveLength(1);
    expect(about(blank)).toEqual([]);
  } finally {
    await receiver.close();
  }
});

test('quiet mode is private to the workspace’s members @api', async ({ request }) => {
  const owner = await createAccount(request);
  const stranger = await createAccount(request);
  const listed = await request.get('/api/webhooks', { headers: owner.headers });
  const workspaceId = webhooksResponseSchema.parse(await listed.json()).workspaces[0]!.id;
  const read = await request.get(`/api/webhooks/quiet-mode?workspaceId=${workspaceId}`, {
    headers: owner.headers,
  });
  expect(read.status()).toBe(200);
  expect(read.headers()['cache-control']).toBe('no-store');
  expect(webhookQuietModeSchema.parse(await read.json())).toEqual({
    workspaceId,
    quiet: false,
    since: null,
    enabledWebhooks: 0,
  });
  for (const attempt of [
    request.get(`/api/webhooks/quiet-mode?workspaceId=${workspaceId}`, {
      headers: stranger.headers,
    }),
    request.put('/api/webhooks/quiet-mode', {
      headers: stranger.headers,
      data: { workspaceId, quiet: true },
    }),
  ])
    expect((await attempt).status()).toBe(404);
});

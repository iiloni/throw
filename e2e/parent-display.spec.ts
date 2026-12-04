import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

type Headers = Record<string, string>;

/**
 * Launch feature holds Migrate data and Flip flag; Approve schema blocks Migrate data, which
 * blocks its sibling Flip flag, and Flip flag blocks Announce it. Tidy desk stands alone.
 */
async function seed(page: Page) {
  const { headers } = await signUp(page);
  const request = page.request;
  const [ws] = await shapeRows(request, 'workspaces', headers);
  const workspaceId = String(ws?.id);
  const statuses = (
    [
      ['Backlog', 'backlog', true],
      ['Working', 'active', true],
      ['Done', 'done', true],
      ['Cancelled', 'cancelled', true],
    ] as const
  ).map(([name, category, isDefault], index) => ({
    id: randomUUID(),
    name,
    category,
    isDefault,
    position: `a${index}`,
  }));
  const project = {
    id: randomUUID(),
    workspaceId,
    name: 'App',
    key: 'APP',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses,
  };
  expect((await request.post('/api/projects', { headers, data: project })).status()).toBe(201);
  const status = (name: string) => statuses.find((row) => row.name === name)!.id;
  const task = (title: string, statusName: string, position: string, parentId?: string) =>
    makeTask(request, headers, {
      projectId: project.id,
      title,
      statusId: status(statusName),
      position,
      parentId: parentId ?? null,
    });
  const parent = await task('Launch feature', 'Working', 'a0');
  const migrate = await task('Migrate data', 'Working', 'a1', parent);
  const flip = await task('Flip flag', 'Working', 'a2', parent);
  const approve = await task('Approve schema', 'Working', 'a3');
  const announce = await task('Announce it', 'Working', 'a4');
  await task('Tidy desk', 'Working', 'a5');
  await blocks(request, headers, approve, migrate);
  await blocks(request, headers, migrate, flip);
  await blocks(request, headers, flip, announce);
  return { workspaceId, projectId: project.id, parent, migrate };
}

async function makeTask(
  request: APIRequestContext,
  headers: Headers,
  task: {
    projectId: string;
    title: string;
    statusId: string;
    position: string;
    parentId: string | null;
  },
) {
  const id = randomUUID();
  const response = await request.post('/api/tasks', {
    headers,
    data: { id, priority: 3, description: null, descriptionVersion: null, ...task },
  });
  expect(response.status()).toBe(201);
  return id;
}

async function blocks(
  request: APIRequestContext,
  headers: Headers,
  blockerId: string,
  blockedId: string,
) {
  const response = await request.post('/api/task-relations', {
    headers,
    data: { id: randomUUID(), sourceTaskId: blockerId, targetTaskId: blockedId, kind: 'blocks' },
  });
  expect(response.status()).toBe(201);
}

const card = (page: Page, name: string) => page.getByRole('article', { name, exact: true });

test('with subtasks as cards, an open parent steps aside and its subtasks open it', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('throw-board-settings', JSON.stringify({ subtasksAsCards: true })),
  );
  const { workspaceId, projectId, parent } = await seed(page);
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=board`);

  const migrate = card(page, 'APP-2 Migrate data');
  await expect(migrate).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'APP-3 Flip flag')).toBeVisible();
  // The subtasks stand for their parent: it is not a card beside them.
  await expect(card(page, 'APP-1 Launch feature')).toHaveCount(0);
  // Its subtask cards name it, and open it.
  const mark = migrate.getByRole('button', {
    name: 'Subtask of APP-1 Launch feature. Open parent',
  });
  await expect(mark).toHaveText('Launch feature');
  await page.screenshot({ path: test.info().outputPath('board.png') });
  await mark.click();
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Launch feature');
  await expect(page).toHaveURL(new RegExp(`task=${parent}`));
});

test('the dependency graph draws a parent as the group its subtasks stand in', async ({ page }) => {
  const { workspaceId, projectId, parent } = await seed(page);
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=graph`);

  const group = page.locator(`[data-graph-group="${parent}"]`);
  await expect(group).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const canvas = page.locator('[data-graph-canvas]');
  const title = canvas.getByRole('button', { name: /^APP-1 Launch feature, 0 of 2 subtasks done/ });
  await expect(title).toBeVisible();
  // The parent is a frame, not a node card of its own; its subtasks sit inside it.
  await expect(canvas.locator('[data-graph-node]:not([data-group])')).toHaveCount(4);
  const inside = async (name: RegExp) => {
    const frame = (await group.boundingBox())!;
    const node = (await canvas.getByRole('button', { name }).boundingBox())!;
    return (
      node.x >= frame.x &&
      node.y >= frame.y &&
      node.x + node.width <= frame.x + frame.width + 0.5 &&
      node.y + node.height <= frame.y + frame.height + 0.5
    );
  };
  await expect.poll(() => inside(/^APP-2 Migrate data/)).toBe(true);
  await expect.poll(() => inside(/^APP-3 Flip flag/)).toBe(true);
  await expect.poll(() => inside(/^APP-4 Approve schema/)).toBe(false);
  // Edges into and out of the group reach the subtasks themselves.
  await expect(page.locator('[data-graph-edge]')).toHaveCount(3);
  await page.waitForTimeout(800);
  await page.screenshot({ path: test.info().outputPath('graph.png') });

  await title.click();
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Launch feature');
});

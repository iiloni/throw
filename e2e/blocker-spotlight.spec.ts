import { randomUUID } from 'node:crypto';
import { boardAtRest, finger } from './board-helpers';
import { type APIRequestContext, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

type Headers = Record<string, string>;

async function makeProject(
  request: APIRequestContext,
  headers: Headers,
  workspaceId: string,
  key: string,
  name: string,
  statuses: {
    name: string;
    category: 'backlog' | 'active' | 'done' | 'cancelled';
    isDefault: boolean;
  }[],
) {
  const project = {
    id: randomUUID(),
    workspaceId,
    name,
    key,
    color: key === 'APP' ? 'teal' : 'orange',
    icon: null,
    position: key === 'APP' ? 'a0' : 'a1',
    statuses: statuses.map((status, index) => ({
      id: randomUUID(),
      ...status,
      position: `a${index}`,
    })),
  };
  expect((await request.post('/api/projects', { headers, data: project })).status()).toBe(201);
  const statusId = (nameToFind: string) =>
    project.statuses.find((row) => row.name === nameToFind)!.id;
  return { ...project, statusId };
}

async function makeTask(
  request: APIRequestContext,
  headers: Headers,
  projectId: string,
  title: string,
  statusId: string,
  position: string,
  parentId: string | null = null,
) {
  const id = randomUUID();
  const response = await request.post('/api/tasks', {
    headers,
    data: {
      id,
      projectId,
      title,
      statusId,
      priority: 3,
      position,
      parentId,
      description: null,
      descriptionVersion: null,
    },
  });
  expect(response.status()).toBe(201);
  return id;
}

async function addBlocksRelation(
  request: APIRequestContext,
  headers: Headers,
  blockerId: string,
  blockedId: string,
) {
  const response = await request.post('/api/task-relations', {
    headers,
    data: {
      id: randomUUID(),
      sourceTaskId: blockerId,
      targetTaskId: blockedId,
      kind: 'blocks',
    },
  });
  expect(response.status()).toBe(201);
}

/**
 * Waits until the board's columns have finished folding and its cards stand still.
 *
 * A fold slides the cards for half a second. `hover()` waits only for two frames with the badge
 * in one place, which a slow tab can give halfway: the badge then slides on from under the
 * pointer, and nothing lights up. So this waits for the slide itself to end.
 */
async function columnsAtRest(page: Page) {
  await page.evaluate(async () => {
    const slides = () =>
      document
        .getAnimations()
        .filter(
          (animation) =>
            animation instanceof CSSTransition &&
            animation.effect instanceof KeyframeEffect &&
            animation.effect.target?.matches('.board-column[data-column]'),
        );
    for (let running = slides(); running.length > 0; running = slides())
      await Promise.allSettled(running.map((animation) => animation.finished));
  });
  // The project board's Backlog closes on a spring, which is no transition.
  await boardAtRest(page);
}

/**
 * Stops the page's timers, so that a short hover or tap lasts only as long as `page.clock.runFor`
 * says, however slowly the test's own steps run. `page.clock.resume()` starts them again.
 *
 * Load no page after this: Playwright starts the next page's clock ahead of its animations, which
 * then stand at their first frame for seconds.
 */
async function pauseTimers(page: Page) {
  await page.clock.install();
  // The clock only pauses at a time still to come: far enough ahead for a slow machine.
  await page.clock.pauseAt(Date.now() + 60_000);
}

test('lingering on a blocked card badge spotlights blockers, highlights collapsed strips, and clears immediately', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Blocker spotlight is a desktop hover interaction');

  const { headers } = await signUp(page);
  const [ws] = await shapeRows(page.request, 'workspaces', headers);
  const workspaceId = String(ws?.id);

  const app = await makeProject(page.request, headers, workspaceId, 'APP', 'App', [
    { name: 'Backlog', category: 'backlog', isDefault: true },
    { name: 'Working', category: 'active', isDefault: true },
    { name: 'Review', category: 'active', isDefault: false },
    { name: 'Done', category: 'done', isDefault: true },
    { name: 'Cancelled', category: 'cancelled', isDefault: true },
  ]);
  const ops = await makeProject(page.request, headers, workspaceId, 'OPS', 'Operations', [
    { name: 'Backlog', category: 'backlog', isDefault: true },
    { name: 'Working', category: 'active', isDefault: true },
    { name: 'Done', category: 'done', isDefault: true },
    { name: 'Cancelled', category: 'cancelled', isDefault: true },
  ]);

  const blocked = await makeTask(
    page.request,
    headers,
    app.id,
    'Ship the release',
    app.statusId('Working'),
    'a0',
  );
  const visibleBlocker = await makeTask(
    page.request,
    headers,
    app.id,
    'Finish the API',
    app.statusId('Working'),
    'a1',
  );
  const collapsedBlocker = await makeTask(
    page.request,
    headers,
    app.id,
    'Sign off QA',
    app.statusId('Review'),
    'a2',
  );
  const backlogBlocker = await makeTask(
    page.request,
    headers,
    app.id,
    'Prepare rollout checklist',
    app.statusId('Backlog'),
    'a3',
  );
  await makeTask(page.request, headers, app.id, 'Write changelog', app.statusId('Working'), 'a4');
  const opsBlocker = await makeTask(
    page.request,
    headers,
    ops.id,
    'Rotate keys',
    ops.statusId('Working'),
    'a0',
  );

  await addBlocksRelation(page.request, headers, visibleBlocker, blocked);
  await addBlocksRelation(page.request, headers, collapsedBlocker, blocked);
  await addBlocksRelation(page.request, headers, backlogBlocker, blocked);
  await addBlocksRelation(page.request, headers, opsBlocker, blocked);

  // Cross-project board spotlights blockers from another project and collapsed category columns too.
  await page.goto(`/w/${workspaceId}/board`);
  const wsBlockedCard = page.getByRole('article', { name: 'APP-1 Ship the release', exact: true });
  const wsOpsBlocker = page.getByRole('article', { name: 'OPS-1 Rotate keys', exact: true });
  const wsUnrelated = page.getByRole('article', { name: 'APP-5 Write changelog', exact: true });
  await expect(wsBlockedCard).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(wsOpsBlocker).toBeVisible();

  await page.getByRole('button', { name: 'Collapse Backlog column', exact: true }).click();
  const wsBacklogStrip = page.getByRole('button', { name: 'Expand Backlog column', exact: true });
  await expect(wsBacklogStrip).toBeVisible();
  await columnsAtRest(page);

  await wsBlockedCard.locator('[data-blocked]').hover();
  await expect(wsBlockedCard).toHaveAttribute('data-spotlight', 'blocked', { timeout: 3000 });
  await expect(wsOpsBlocker).toHaveAttribute('data-spotlight', 'blocker');
  await expect(wsUnrelated).toHaveAttribute('data-spotlight', 'dimmed');
  await expect(wsBacklogStrip).toHaveAttribute('data-spotlight', 'blocker');
  await page.mouse.move(10, 10);
  await expect(wsBlockedCard).not.toHaveAttribute('data-spotlight');
  await expect(wsBacklogStrip).not.toHaveAttribute('data-spotlight');

  await page.goto(`/w/${workspaceId}/p/${app.id}?view=board`);
  const blockedCard = page.getByRole('article', { name: 'APP-1 Ship the release', exact: true });
  const blockerCard = page.getByRole('article', { name: 'APP-2 Finish the API', exact: true });
  const unrelatedCard = page.getByRole('article', { name: 'APP-5 Write changelog', exact: true });
  await expect(blockedCard).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(blockerCard).toBeVisible();
  await expect(unrelatedCard).toBeVisible();

  // Fold the Review column and collapse Backlog so their blockers sit inside collapsed strips.
  await page.getByRole('button', { name: 'Collapse Review column', exact: true }).click();
  const closeBacklog = page.getByRole('button', { name: 'Close backlog', exact: true });
  if (await closeBacklog.isVisible()) await closeBacklog.click();
  const reviewStrip = page.getByRole('button', { name: 'Expand Review column', exact: true });
  const backlogStrip = page.getByRole('button', { name: /Open backlog/ });
  await expect(reviewStrip).toBeVisible();
  await expect(backlogStrip).toBeVisible();

  const badge = blockedCard.locator('[data-blocked]');
  await expect(badge).toBeVisible();
  await columnsAtRest(page);

  // Brief hover shows no spotlight flash across the board.
  await pauseTimers(page);
  await badge.hover();
  await page.clock.runFor(150);
  await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  await expect(unrelatedCard).not.toHaveAttribute('data-spotlight');
  await page.mouse.move(10, 10);
  await page.clock.runFor(600);
  await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  await page.clock.resume();

  // Lingering on the badge activates the spotlight smoothly.
  await badge.hover();
  await expect(blockedCard).toHaveAttribute('data-spotlight', 'blocked', { timeout: 3000 });
  await expect(blockerCard).toHaveAttribute('data-spotlight', 'blocker');
  await expect(unrelatedCard).toHaveAttribute('data-spotlight', 'dimmed');
  await expect(reviewStrip).toHaveAttribute('data-spotlight', 'blocker');
  await expect(backlogStrip).toHaveAttribute('data-spotlight', 'blocker');
  await expect(page.getByRole('tooltip')).toContainText('1 in Operations');

  // Unrelated card visually dims while blocker stays at full opacity.
  await expect
    .poll(() => unrelatedCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
    .toBeLessThan(0.5);
  await expect
    .poll(() => blockerCard.evaluate((el) => Number.parseFloat(getComputedStyle(el).opacity)))
    .toBe(1);

  // Moving the pointer off clears the spotlight immediately.
  await page.mouse.move(10, 10);
  await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  await expect(blockerCard).not.toHaveAttribute('data-spotlight');
  await expect(unrelatedCard).not.toHaveAttribute('data-spotlight');
  await expect(reviewStrip).not.toHaveAttribute('data-spotlight');
  await expect(backlogStrip).not.toHaveAttribute('data-spotlight');

  // Escape dismisses an active spotlight cleanly.
  await badge.hover();
  await expect(blockedCard).toHaveAttribute('data-spotlight', 'blocked', { timeout: 3000 });
  await page.keyboard.press('Escape');
  await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  await expect(unrelatedCard).not.toHaveAttribute('data-spotlight');

  // Clicking the card cancels spotlight and opens the task pane.
  await page.mouse.move(10, 10);
  await badge.hover();
  await expect(blockedCard).toHaveAttribute('data-spotlight', 'blocked', { timeout: 3000 });
  await blockedCard.click();
  await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  await expect(page.getByLabel('Task', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
});

test('a task blocked by its own subtask highlights the subtask underlay and pip without bordering the parent', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Blocker spotlight is a desktop hover interaction');

  const { headers } = await signUp(page);
  const [ws] = await shapeRows(page.request, 'workspaces', headers);
  const workspaceId = String(ws?.id);

  const app = await makeProject(page.request, headers, workspaceId, 'APP', 'App', [
    { name: 'Backlog', category: 'backlog', isDefault: true },
    { name: 'Working', category: 'active', isDefault: true },
    { name: 'Done', category: 'done', isDefault: true },
    { name: 'Cancelled', category: 'cancelled', isDefault: true },
  ]);

  const parentId = await makeTask(
    page.request,
    headers,
    app.id,
    'Launch rollout',
    app.statusId('Working'),
    'a0',
  );
  const blockerSubtaskId = await makeTask(
    page.request,
    headers,
    app.id,
    'Verify migration',
    app.statusId('Working'),
    'a0',
    parentId,
  );
  const otherSubtaskId = await makeTask(
    page.request,
    headers,
    app.id,
    'Update changelog',
    app.statusId('Backlog'),
    'a1',
    parentId,
  );
  await makeTask(page.request, headers, app.id, 'Unrelated work', app.statusId('Working'), 'a1');
  await addBlocksRelation(page.request, headers, blockerSubtaskId, parentId);

  await page.goto(`/w/${workspaceId}/p/${app.id}?view=board`);
  const parentCard = page.getByRole('article', { name: 'APP-1 Launch rollout', exact: true });
  const unrelatedCard = page.getByRole('article', { name: 'APP-4 Unrelated work', exact: true });
  await expect(parentCard).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(unrelatedCard).toBeVisible();

  const underlay = page.locator('[data-subtask-underlay]');
  const blockerPip = page.locator(`[data-subtask-pip="${blockerSubtaskId}"]`);
  const otherPip = page.locator(`[data-subtask-pip="${otherSubtaskId}"]`);
  await expect(underlay).toBeVisible();
  await columnsAtRest(page);

  await parentCard.locator('[data-blocked]').hover();
  await expect(parentCard).toHaveAttribute('data-spotlight', 'parent', { timeout: 3000 });
  await expect(underlay).toHaveAttribute('data-spotlight', 'blocker');
  await expect(blockerPip).toHaveAttribute('data-spotlight', 'blocker');
  await expect(otherPip).not.toHaveAttribute('data-spotlight');
  await expect(unrelatedCard).toHaveAttribute('data-spotlight', 'dimmed');

  // Clear immediately on mouse leave.
  await page.mouse.move(10, 10);
  await expect(parentCard).not.toHaveAttribute('data-spotlight');
  await expect(underlay).not.toHaveAttribute('data-spotlight');
  await expect(blockerPip).not.toHaveAttribute('data-spotlight');
  await expect(unrelatedCard).not.toHaveAttribute('data-spotlight');
});

test.describe('on a touch tablet', () => {
  // A tablet in landscape: wide enough for the desktop board's columns, with only a finger.
  test.use({ viewport: { width: 1180, height: 820 }, hasTouch: true });

  test('holding a blocked card badge spotlights its blockers until the finger lifts', async ({
    page,
    isMobile,
    browserName,
  }) => {
    test.skip(isMobile, 'A phone pages its columns, and leaves the badge to the card');
    test.skip(browserName !== 'chromium', 'Real touches come through Chromium’s input domain');

    const { headers } = await signUp(page);
    const [ws] = await shapeRows(page.request, 'workspaces', headers);
    const workspaceId = String(ws?.id);
    const app = await makeProject(page.request, headers, workspaceId, 'APP', 'App', [
      { name: 'Backlog', category: 'backlog', isDefault: true },
      { name: 'Working', category: 'active', isDefault: true },
      { name: 'Review', category: 'active', isDefault: false },
      { name: 'Done', category: 'done', isDefault: true },
      { name: 'Cancelled', category: 'cancelled', isDefault: true },
    ]);
    const blocked = await makeTask(
      page.request,
      headers,
      app.id,
      'Ship the release',
      app.statusId('Working'),
      'a0',
    );
    const blocker = await makeTask(
      page.request,
      headers,
      app.id,
      'Sign off QA',
      app.statusId('Review'),
      'a0',
    );
    await makeTask(page.request, headers, app.id, 'Write changelog', app.statusId('Working'), 'a1');
    await addBlocksRelation(page.request, headers, blocker, blocked);

    await page.goto(`/w/${workspaceId}/p/${app.id}?view=board`);
    const blockedCard = page.getByRole('article', { name: 'APP-1 Ship the release', exact: true });
    const blockerCard = page.getByRole('article', { name: 'APP-2 Sign off QA', exact: true });
    const unrelatedCard = page.getByRole('article', { name: 'APP-3 Write changelog', exact: true });
    await expect(blockedCard).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(blockerCard).toBeVisible();
    const badge = blockedCard.locator('[data-blocked]');
    const pane = page.getByLabel('Task', { exact: true });
    const touch = await finger(page);

    // Held past the board's long press: the blockers light up, and the card stays put.
    await touch.press(badge, 700);
    await expect(blockedCard).toHaveAttribute('data-spotlight', 'blocked');
    await expect(blockerCard).toHaveAttribute('data-spotlight', 'blocker');
    await expect(unrelatedCard).toHaveAttribute('data-spotlight', 'dimmed');
    await expect(badge).toHaveAttribute('data-spotlight-trigger', 'active');
    await expect(page.locator('article[data-overlay]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Clear selection' })).toHaveCount(0);

    // Lifting hides it at once, and opens nothing.
    await touch.lift();
    await expect(blockedCard).not.toHaveAttribute('data-spotlight');
    await expect(blockerCard).not.toHaveAttribute('data-spotlight');
    await expect(unrelatedCard).not.toHaveAttribute('data-spotlight');
    await page.waitForTimeout(300);
    await expect(pane).toBeHidden();
    await expect(page.getByRole('button', { name: 'Clear selection' })).toHaveCount(0);

    // A finger that lands just beside the badge, on the card's number, still reaches it.
    const box = (await badge.boundingBox())!;
    await touch.press({ x: box.x - 8, y: box.y + box.height + 6 }, 700);
    await expect(blockedCard).toHaveAttribute('data-spotlight', 'blocked');
    await expect(page.getByRole('button', { name: 'Clear selection' })).toHaveCount(0);
    await touch.lift();
    await expect(blockedCard).not.toHaveAttribute('data-spotlight');
    await page.waitForTimeout(300);
    await expect(pane).toBeHidden();

    // Further off, the press is the card's own, and its long press selects it.
    await touch.press({ x: box.x - 30, y: box.y + box.height / 2 }, 700);
    await expect(blockedCard).not.toHaveAttribute('data-spotlight');
    await touch.lift();
    await expect(page.getByRole('button', { name: 'Clear selection' })).toBeVisible();
    await page.getByRole('button', { name: 'Clear selection' }).click();

    // A finger that sets off scrolling from the badge never lights the board.
    await touch.press(badge, 40);
    await touch.move({ x: box.x + box.width / 2, y: box.y + box.height / 2 + 60 }, 120);
    await touch.hold(500);
    await expect(blockedCard).not.toHaveAttribute('data-spotlight');
    await touch.lift();

    // A tap on the badge is still a tap on the card.
    await page.waitForTimeout(300);
    await pauseTimers(page);
    await touch.press(badge, 0);
    await page.clock.runFor(60);
    await touch.lift();
    await page.clock.resume();
    await expect(pane).toBeVisible();
    await expect(blockedCard).not.toHaveAttribute('data-spotlight');
  });
});

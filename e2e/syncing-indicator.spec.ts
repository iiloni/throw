import { addWorkspace, card, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync } from './helpers';

/** The pill, of which a screen draws one: over a phone's dock, or in the rail. */
const syncing = (page: Page) => page.locator('[data-syncing]');

/** Holds back what the server answers about tasks, in this tab alone, until it is let go. */
async function holdTasks(page: Page) {
  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  await page.route(/\/api\/shapes\/tasks\b/, async (route) => {
    await held;
    await route.fallback().catch(() => {});
  });
  return letGo;
}

/** Waits until the device has these tasks saved, which it opens with while requests are held. */
async function waitForSavedTasks(page: Page, ids: string[]) {
  await waitForDeviceSync(page);
  await expect
    .poll(
      () =>
        page.evaluate(async (ids) => {
          const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
          const rows: { key: string | number }[] =
            await tasksCollection.config.persistence.adapter.scanRows('tasks');
          return ids.every((id) => rows.some(({ key }) => key === id));
        }, ids),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

/** Another device renames a task. */
async function rename(
  page: Page,
  headers: Record<string, string>,
  id: string,
  before: string,
  after: string,
) {
  const response = await page.request.patch(`/api/tasks/${id}`, {
    headers,
    data: { changeId: crypto.randomUUID(), changes: { title: { before, after } } },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

/** Takes the page to the background or brings it back, as Electric's client is told of it. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

test('says that changes may still arrive after a reload and after a return', async ({ page }) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForSavedTasks(page, [id]);
  await expect(syncing(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });

  let letGo = await holdTasks(page);
  await rename(page, fixture.headers, id, 'Bake bread', 'Bake rye');
  await page.reload();
  // The device's own rows show at once.
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(syncing(page)).toBeVisible();
  await expect(syncing(page)).toHaveText('Syncing…');
  const before = await card(page, 'Bake bread').boundingBox();
  letGo();
  await expect(syncing(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  // Without a wait: it goes only once the change is on screen.
  expect(await card(page, 'Bake rye').count()).toBe(1);
  // Nothing moved for it.
  expect(await card(page, 'Bake rye').boundingBox()).toEqual(before);

  // Somebody else's change to an open app says nothing.
  let mentioned = false;
  await page.exposeFunction('noteSyncing', () => {
    mentioned = true;
  });
  await page.evaluate(() => {
    new MutationObserver(() => {
      if (document.querySelector('[data-syncing]'))
        void (window as unknown as { noteSyncing: () => void }).noteSyncing();
    }).observe(document.body, { childList: true, subtree: true });
  });
  await rename(page, fixture.headers, id, 'Bake rye', 'Bake buns');
  await expect(card(page, 'Bake buns')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  expect(mentioned).toBe(false);

  await setHidden(page, true);
  await rename(page, fixture.headers, id, 'Bake buns', 'Bake rolls');
  await page.unroute(/\/api\/shapes\/tasks\b/);
  letGo = await holdTasks(page);
  await setHidden(page, false);
  await expect(syncing(page)).toBeVisible();
  await expect(card(page, 'Bake buns')).toBeVisible();
  letGo();
  await expect(syncing(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  expect(await card(page, 'Bake rolls').count()).toBe(1);
});

test('stays until all tasks are there when a start has to download them again', async ({
  page,
}) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const { headers, ids } = fixture;
  const other = await addWorkspace(page, headers);
  await waitForSavedTasks(page, [ids['Bake bread']!, other.task]);
  const address = page.url();
  // Closed, while the user leaves a workspace: its tasks move out of what the device has saved.
  await page.goto('about:blank');
  const removed = await page.request.delete(`/api/workspaces/${other.workspace}`, { headers });
  expect(removed.status()).toBe(200);

  let letGo = () => {};
  const held = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  let downloads = 0;
  await page.route(/\/api\/shapes\/tasks\b.*[?&]offset=-1\b/, async (route) => {
    downloads += 1;
    await held;
    await route.fallback().catch(() => {});
  });
  await page.goto(address);
  await expect.poll(() => downloads, { timeout: APP_LOAD_TIMEOUT }).toBe(1);
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(syncing(page)).toBeVisible();
  // Longer than the other tables take, and than it would stay for them.
  await page.waitForTimeout(3000);
  await expect(syncing(page)).toBeVisible();
  letGo();
  await expect(syncing(page)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
  const shown = await page.evaluate(async () => {
    const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    return [...tasksCollection.keys()].map(String).sort();
  });
  expect(shown).toEqual(Object.values(ids).sort());
});

test('can be seen on every screen', async ({ page, isMobile }) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const { workspaceId, projectIds, ids } = fixture;
  const project = `/w/${workspaceId}/p/${projectIds.Kitchen}`;
  await waitForSavedTasks(page, [ids['Bake bread']!]);
  await holdTasks(page);
  for (const path of [
    project,
    `/w/${workspaceId}/board`,
    `${project}?task=${ids['Bake bread']}`,
    `/w/${workspaceId}/activity`,
    '/settings',
  ]) {
    await page.goto(path);
    await expect(syncing(page), path).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    if (path.includes('task='))
      await expect(
        page.getByRole(isMobile ? 'dialog' : 'region', { name: 'Task', exact: true }),
      ).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    // Nothing covers it. It lets touches through, so for the check it takes them.
    await expect
      .poll(
        () =>
          syncing(page).evaluate((pill: HTMLElement) => {
            pill.style.pointerEvents = 'auto';
            const { x, y, width, height } = pill.getBoundingClientRect();
            const top = document.elementFromPoint(x + width / 2, y + height / 2);
            return width > 0 && !!top && pill.contains(top);
          }),
        { message: path },
      )
      .toBe(true);
  }
  if (isMobile) return;
  // The shut rail has no room for the word.
  await page.getByRole('button', { name: 'Collapse navigation' }).click();
  await expect(page.locator('[data-rail]')).toHaveAttribute('data-expanded', 'false');
  await expect(syncing(page)).toBeVisible();
  await expect
    .poll(() => syncing(page).evaluate((pill) => pill.getBoundingClientRect().width))
    .toBeLessThan(40);
});

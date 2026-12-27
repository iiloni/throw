import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

// Something in front of the server can answer 401, which says nothing about the session (ADR 0003).

const signInPage = {
  status: 401,
  contentType: 'text/html',
  headers: { 'WWW-Authenticate': 'Bearer' },
  body: '<html><h1>401 Authorization Required</h1>nginx</html>',
};

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

/** Has the outbox try again now, as returning to the app does, rather than after its wait. */
const retry = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

const status = (page: Page, text: string) => page.getByRole('status').filter({ hasText: text });

async function expectSaved(page: Page, headers: Record<string, string>, id: string) {
  await expect
    .poll(async () => (await taskRow(page, headers, id))?.title, { timeout: APP_LOAD_TIMEOUT })
    .toBe('Bake rye');
  await expect(status(page, 'Offline')).toBeHidden();
  await expect(card(page, 'Bake rye')).toBeVisible();
}

test('a proxy that asks for a sign-in reads as offline until it lets the app through', async ({
  page,
}) => {
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  let refusing = true;
  let sent = 0;
  await page.route('**/api/**', (route) => {
    if (!refusing) return route.fallback();
    if (route.request().method() === 'PATCH') sent += 1;
    return route.fulfill(signInPage);
  });
  await rename(page, id, 'Bake rye');
  await expect(status(page, 'Offline')).toContainText('1 unsaved');
  // Each try ends at the check before it, so the change is not sent over and over.
  for (let tries = 0; tries < 3; tries += 1) {
    const check = page.waitForResponse('**/api/compatibility');
    await retry(page);
    await check;
  }
  expect(sent).toBeLessThanOrEqual(1);
  await expect(status(page, 'Offline')).toBeVisible();
  await expect(status(page, 'Signed out')).toBeHidden();
  await expect(card(page, 'Bake rye')).toBeVisible();

  refusing = false;
  await retry(page);
  await expectSaved(page, headers, id);
});

test('a change that a proxy answers with a 401 is kept and sent later', async ({ page }) => {
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  let refusing = true;
  let sent = 0;
  await page.route(`**/api/tasks/${id}`, (route) => {
    if (!refusing) return route.fallback();
    sent += 1;
    return route.fulfill(signInPage);
  });
  await rename(page, id, 'Bake rye');
  await expect.poll(() => sent).toBeGreaterThanOrEqual(1);
  await expect(status(page, 'Offline')).toContainText('1 unsaved');
  await retry(page);
  await expect.poll(() => sent).toBeGreaterThanOrEqual(2);
  await expect(status(page, 'Offline')).toBeVisible();
  await expect(status(page, 'Signed out')).toBeHidden();
  await expect(card(page, 'Bake rye')).toBeVisible();

  refusing = false;
  await retry(page);
  await expectSaved(page, headers, id);
});

/** The board shows before the device has saved its rows, which a reload without the tables needs. */
async function waitForSavedBoard(page: Page, taskId: string) {
  await expect
    .poll(
      () =>
        page.evaluate(async (taskId) => {
          const { projectsCollection, statusesCollection, tasksCollection, workspacesCollection } =
            await import(/* @vite-ignore */ '/src/lib/collections.ts');
          const { adapter } = tasksCollection.config.persistence;
          const saved = async ({ id }: { id: string }) =>
            (await adapter.scanRows(id)) as Array<{ key: string | number }>;
          const [tasks, ...others] = await Promise.all([
            saved(tasksCollection),
            ...[projectsCollection, statusesCollection, workspacesCollection].map(saved),
          ]);
          return tasks.some(({ key }) => key === taskId) && others.every((rows) => rows.length > 0);
        }, taskId),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

test('tables that a proxy refuses read as offline, though the check gets through', async ({
  page,
}) => {
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  let refusing = true;
  let refused = 0;
  await page.route('**/api/shapes/**', (route) => {
    if (!refusing) return route.fallback();
    refused += 1;
    return route.fulfill(signInPage);
  });
  await waitForSavedBoard(page, id);
  await page.reload();
  await expect(status(page, 'Offline')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // The device's own rows still show, as without a connection.
  await expect(card(page, 'Bake bread')).toBeVisible();
  const before = refused;
  await expect.poll(() => refused, { timeout: 30_000 }).toBeGreaterThan(before);
  await expect(status(page, 'Offline')).toBeVisible();
  await expect(status(page, 'Signed out')).toBeHidden();

  refusing = false;
  await expect(status(page, 'Offline')).toBeHidden({ timeout: 30_000 });
  await rename(page, id, 'Bake rye');
  await expectSaved(page, headers, id);
});

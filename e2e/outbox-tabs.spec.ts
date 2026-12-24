import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync, waitForQueuedWrites } from './helpers';

// Tabs share one outbox per account (ADR 0002).

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

const syncStatus = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
    return getSyncStatus() as { pending: number; offline: boolean; sharedTab: boolean };
  });

async function openSecondTab(page: Page, title: string) {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  await expect(card(tab, title)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForDeviceSync(tab);
  expect((await syncStatus(tab)).sharedTab).toBe(true);
  return tab;
}

test('a tab that closes leaves the outbox to the next, which sends each change once', async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const second = await openSecondTab(page, 'Bake bread');

  // The first request reaches the server, but its tab closes before the answer.
  let arrived = () => {};
  const sending = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let held: Route | undefined;
  const sent: string[] = [];
  await context.route(`**/api/tasks/${id}`, async (route) => {
    const { changes } = route.request().postDataJSON() as {
      changes?: { title?: { after: string } };
    };
    if (changes?.title) sent.push(changes.title.after);
    if (held) return route.continue();
    held = route;
    await route.fetch();
    arrived();
  });
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await sending;
  await waitForQueuedWrites(page);
  await page.close();

  await expect
    .poll(async () => (await taskRow(second, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Second');
  await expect(card(second, 'Second')).toBeVisible();
  // Once each, in order, besides the one whose answer was lost.
  expect(sent).toEqual(['First', 'First', 'Second']);
  await expect.poll(() => syncStatus(second)).toMatchObject({ pending: 0, sharedTab: false });
});

test('a change waiting behind one that has not streamed back says when the server is gone', async ({
  page,
}) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  let server: 'up' | 'stalled' | 'down' = 'stalled';
  const stalled: Route[] = [];
  await page.route('**/api/**', async (route) => {
    if (server === 'down') return route.abort('connectionrefused');
    if (server === 'stalled' && route.request().url().includes('/api/shapes/')) {
      stalled.push(route);
      return;
    }
    return route.fallback();
  });
  await rename(page, id, 'First');
  await expect.poll(async () => (await taskRow(page, fixture.headers, id))?.title).toBe('First');
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
  // Not sent before the stream brings the first back.
  await rename(page, id, 'Second');
  await expect(page.getByRole('status').filter({ hasText: 'Saving…' })).toBeVisible();
  server = 'down';
  await Promise.all(stalled.splice(0).map((route) => route.abort('connectionrefused')));
  await expect(page.getByRole('status').filter({ hasText: 'Offline · 1 unsaved' })).toBeVisible({
    timeout: 10_000,
  });

  server = 'up';
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Second');
  await expect.poll(() => syncStatus(page)).toMatchObject({ pending: 0, offline: false });
});

test('tabs opened at once all keep a copy on the device', async ({ page, context, isMobile }) => {
  test.skip(isMobile, 'The local database does not depend on the layout.');
  test.slow();
  await workspaceFixture(page);
  const url = page.url();
  // Left by tabs that closed. Every SQLite worker that starts removes them, and two that remove
  // the same one get in each other's way.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    for (let i = 0; i < 100; i++) await root.getDirectoryHandle(`.ahp-left-${i}`, { create: true });
  });
  const tabs = await Promise.all([1, 2, 3].map(() => context.newPage()));
  await Promise.all(tabs.map((tab) => tab.goto(url)));
  // Not when their tasks show: in Firefox, tabs that share the database start slowly.
  for (const tab of tabs) {
    const stored = await tab.evaluate(async () => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      // Rows kept in memory only have nothing to scan.
      return typeof tasksCollection.config.persistence.adapter.scanRows === 'function';
    });
    expect(stored).toBe(true);
  }
});

test('signing out asks first about changes another tab has queued', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  // Opened before the change, so it has not counted it.
  const second = await openSecondTab(page, 'Bake bread');
  await second.goto('/settings/account');
  const signOut = second.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  let offline = true;
  await page.route('**/api/**', (route) =>
    offline ? route.abort('connectionrefused') : route.fallback(),
  );
  await rename(page, id, 'Queued in the first tab');
  await waitForQueuedWrites(page);

  await signOut.click();
  const confirm = second.getByRole('dialog', { name: 'Sign out?' });
  await expect(confirm).toContainText('Signing out deletes 1 change');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  // Nothing was deleted: the change still reaches the server.
  offline = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect
    .poll(async () => (await taskRow(second, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Queued in the first tab');
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
});

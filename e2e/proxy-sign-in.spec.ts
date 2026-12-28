import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, holdTaskSaves } from './helpers';
import { endOpenRequests } from './server-connection';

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
async function waitForSavedBoard(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { projectsCollection, statusesCollection, tasksCollection, workspacesCollection } =
            await import(/* @vite-ignore */ '/src/lib/collections.ts');
          const unsaved = await Promise.all(
            [workspacesCollection, projectsCollection, statusesCollection, tasksCollection].map(
              // Each through its own adapter, which knows the version of its rows.
              async ({ id, size, config }) => {
                const saved = await config.persistence.adapter.scanRows(id);
                return size > 0 && saved.length === size ? [] : [id];
              },
            ),
          );
          return unsaved.flat();
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toEqual([]);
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
  await waitForSavedBoard(page);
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

/** Waits until every table has caught up. From then on a build's app asks for changes alone (`live`). */
const waitForAllTables = (page: Page) =>
  expect
    .poll(
      () =>
        page.evaluate(async () => {
          const exported: unknown[] = Object.values(
            await import(/* @vite-ignore */ '/src/lib/collections.ts'),
          );
          const tables = exported.filter(
            (each): each is { id: string; isReady: () => boolean } =>
              typeof each === 'object' && each !== null && 'isReady' in each && 'id' in each,
          );
          // Said by name, so that a wait that fails tells which one it was.
          return tables.length > 10
            ? tables.filter((each) => !each.isReady()).map(({ id }) => id)
            : null;
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toEqual([]);

/** Refuses tables in an open app, whose requests the server holds while nothing changes. */
async function refuseTables(page: Page) {
  await waitForAllTables(page);
  let refuses = (_table: string) => true;
  let holdsLive = false;
  const refused = new Map<string, number>();
  await page.route('**/api/shapes/**', (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const table = pathname.split('/').at(-1)!;
    if (!refuses(table)) {
      // The server holds such a request for 20 seconds while nothing changes. A new board still has
      // changes on their way, so here none is answered. The dev server's app never asks this.
      if (holdsLive && searchParams.get('live') === 'true') return;
      return route.fallback();
    }
    refused.set(table, (refused.get(table) ?? 0) + 1);
    return route.fulfill(signInPage);
  });
  await endOpenRequests(page);
  for (const table of ['workspaces', 'tasks', 'tags', 'comments', 'notifications'])
    await expect.poll(() => refused.get(table), { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(0);
  await expect(status(page, 'Offline')).toBeVisible();
  return {
    timesRefused: (table: string) => refused.get(table) ?? 0,
    /** From now on the proxy refuses only the tables that this says. */
    refuseOnly: (next: (table: string) => boolean) => {
      refuses = next;
    },
    /** Lets everything through to a server on which nothing changes. */
    letThroughIdle: () => {
      refuses = () => false;
      holdsLive = true;
    },
  };
}

test('the app is online again soon after a proxy lets its tables through, though nothing changes', async ({
  page,
}) => {
  await workspaceFixture(page);
  await waitForSavedBoard(page);
  const proxy = await refuseTables(page);
  // Until the tables wait for some time between tries.
  await expect
    .poll(() => proxy.timesRefused('tasks'), { timeout: 30_000 })
    .toBeGreaterThanOrEqual(3);

  proxy.letThroughIdle();
  await expect(status(page, 'Offline')).toBeHidden({ timeout: 12_000 });
  // The tables have answered, so "Syncing…" has no silence to wait for (`SILENCE_MS`).
  await expect(page.locator('[data-syncing]')).toBeHidden({ timeout: 2500 });
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('the app stays offline while a proxy still refuses one of its tables', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What the app asks does not depend on the layout.');
  test.slow();
  await workspaceFixture(page);
  await waitForSavedBoard(page);
  const proxy = await refuseTables(page);
  await page.evaluate(() => {
    const seen = window as unknown as { wasOnline: boolean };
    seen.wasOnline = false;
    setInterval(() => {
      const texts = [...document.querySelectorAll('[role=status]')].map((each) => each.textContent);
      if (!texts.some((text) => text?.includes('Offline'))) seen.wasOnline = true;
    }, 20);
  });
  proxy.refuseOnly((table) => table === 'tags');
  const before = proxy.timesRefused('tags');
  await expect
    .poll(() => proxy.timesRefused('tags'), { timeout: 45_000 })
    .toBeGreaterThan(before + 2);
  expect(await page.evaluate(() => (window as unknown as { wasOnline: boolean }).wasOnline)).toBe(
    false,
  );
  proxy.refuseOnly(() => false);
  await expect(status(page, 'Offline')).toBeHidden({ timeout: 16_000 });
});

test('a slow device shows its own rows in the end while a proxy refuses the tables', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'How the device is read does not depend on the layout.');
  test.slow();
  await workspaceFixture(page);
  await waitForSavedBoard(page);
  await page.route('**/api/shapes/**', (route) => route.fulfill(signInPage));
  const release = await holdTaskSaves(page);
  await page.reload();
  await expect(status(page, 'Offline')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // A page gives a database that answers nothing ten seconds before it counts on the server.
  await page.waitForTimeout(13_000);
  await expect(card(page, 'Bake bread')).toBeHidden();
  await release();
  await expect(card(page, 'Bake bread')).toBeVisible();
  await expect(status(page, 'Offline')).toBeVisible();
});

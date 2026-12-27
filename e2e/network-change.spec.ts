import { randomUUID } from 'node:crypto';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { codeOf } from './builds';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium reports net::ERR_NETWORK_CHANGED.');
});

// Playwright cannot abort with NetworkChanged. Drop the real request, check the
// Chromium error, and substitute only its reported reason for the fixture. Other
// failures, such as an aborted navigation, reach the fixture as they are.
function simulateNetworkChange(page: Page, file: RegExp) {
  const failures: string[] = [];
  page.prependListener('requestfailed', (request) => {
    if (!file.test(request.url())) return;
    const { errorText } = request.failure()!;
    failures.push(errorText);
    if (errorText === 'net::ERR_INTERNET_DISCONNECTED')
      request.failure = () => ({ errorText: 'net::ERR_NETWORK_CHANGED' });
  });
  return failures;
}

// Once per tab, the router answers a lazy module that fails by reloading the page itself. The
// next one leaves the app's error screen, which names the route's module even if the network
// change dropped one that it imports.
for (const { lazy, file, tag } of [
  {
    lazy: '/src/routes/_app/settings/shortcuts.tsx?tsr-split=component',
    file: codeOf('/src/routes/_app/settings/shortcuts.tsx?tsr-split=component', 'shortcuts'),
    tag: [],
  },
  {
    lazy: '/src/components/KeyboardShortcuts/ShortcutSettings.tsx',
    file: /\/src\/components\/KeyboardShortcuts\/ShortcutSettings\.tsx$/,
    // A production build has it in the route's own file.
    tag: '@development',
  },
]) {
  const name = `the app's error screen recovers after a network change drops ${lazy}`;
  test(name, { tag }, async ({ page }) => {
    await signUp(page);
    const failures = simulateNetworkChange(page, file);
    let drop = false;
    await page.route(file, (route) => {
      if (!drop) return route.continue();
      drop = false;
      return route.abort('internetdisconnected');
    });
    const errorScreens: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Failed to fetch dynamically imported module'))
        errorScreens.push(message.text());
    });
    // Leaves a page already drawn, outside any load of the test's, for the route.
    const openRoute = async () => {
      await page.goto('/settings/account');
      await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible({
        timeout: APP_LOAD_TIMEOUT,
      });
      drop = true;
      await page.evaluate(() => history.pushState(null, '', '/settings/shortcuts'));
      await expect(page.locator('[data-shortcut-settings]')).toBeVisible({
        timeout: APP_LOAD_TIMEOUT,
      });
    };
    await openRoute();
    // The error screen can also show for a moment before the router's own reload.
    errorScreens.length = 0;
    await openRoute();
    expect(errorScreens).not.toEqual([]);
    expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_INTERNET_DISCONNECTED']);
  });
}

const EDITOR = codeOf(
  '/src/components/DescriptionEditor/DescriptionEditor.tsx',
  'DescriptionEditor',
);
const lazyError = (page: Page) => page.getByText('Failed to fetch dynamically imported module');

/** A project with one task, whose pane loads its description editor lazily. */
async function taskFixture(page: Page) {
  const { headers } = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', headers);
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
    expect((await page.request.post(path, { headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Network',
    key: 'NET',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses,
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    // On the board itself, where a phone keeps its backlog in the drawer.
    statusId: statuses.find((status) => status.category === 'active')!.id,
    title: 'Lazy editor',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  return { board: `/w/${workspaceId}/p/${projectId}?view=board`, taskId };
}

/** Loses the description editor to a network change the first time the page asks for it. */
async function dropEditorOnce(page: Page) {
  const failures = simulateNetworkChange(page, EDITOR);
  await page.route(EDITOR, (route) =>
    failures.length ? route.continue() : route.abort('internetdisconnected'),
  );
  return failures;
}

// React.lazy has no reload of its own, so one drop is enough for the error screen.
test('a lazy component dropped before the test acts restarts the page', async ({ page }) => {
  const { board, taskId } = await taskFixture(page);
  const failures = await dropEditorOnce(page);
  await page.goto(`${board}&task=${taskId}`);
  await expect(page.locator('[contenteditable="true"]').first()).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

test('a lazy component dropped after the test has acted leaves the error screen', async ({
  page,
}) => {
  const { board } = await taskFixture(page);
  const failures = await dropEditorOnce(page);
  await page.goto(board);
  const card = page.getByRole('article', { name: /Lazy editor$/ });
  await expect(card).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const loads = countLoads(page);
  await card.click();
  await expect(lazyError(page)).toBeVisible();
  // Several of the fixture's looks at the page.
  await page.waitForTimeout(1_000);
  await expect(lazyError(page)).toBeVisible();
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  expect(loads()).toBe(0);
});

/** Counts the documents the page asks for from here on. */
function countLoads(page: Page) {
  let loads = 0;
  page.on('request', (request) => {
    if (request.isNavigationRequest()) loads++;
  });
  return () => loads;
}

/** Has the page import /late.js and lose it to a simulated network change. */
async function loseLateModule(page: Page) {
  const failures = simulateNetworkChange(page, /\/late\.js$/);
  await page.route('**/late.js', (route) => route.abort('internetdisconnected'));
  await page.evaluate(() => import(`${location.origin}/late.js`).catch(() => {}));
  await expect.poll(() => failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  // Several of the fixture's looks at the page.
  await page.waitForTimeout(1_000);
}

test('a missing module keeps its error screen, even beside a dropped one', async ({ page }) => {
  await signUp(page);
  await page.route(codeOf('/src/routes/_app/settings/account.tsx', 'account'), (route) =>
    route.fulfill({ status: 404 }),
  );
  await page.goto('/settings/account');
  await expect(lazyError(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const loads = countLoads(page);
  await loseLateModule(page);
  await expect(lazyError(page)).toBeVisible();
  expect(loads()).toBe(0);
});

test('a running app that reports a dropped module is left alone', async ({ page }) => {
  let loads = 0;
  await page.route('**/running', (route) => {
    loads++;
    return route.fulfill({
      contentType: 'text/html',
      body: `<div id="root"><section aria-label="Notifications"></section>
        <main>Failed to fetch dynamically imported module: ${new URL('/late.js', route.request().url())}</main></div>`,
    });
  });
  await page.goto('/running');
  await loseLateModule(page);
  expect(loads).toBe(1);
});

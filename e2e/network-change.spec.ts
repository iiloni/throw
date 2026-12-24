import { randomUUID } from 'node:crypto';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium reports net::ERR_NETWORK_CHANGED.');
});

// Playwright cannot abort with NetworkChanged. Drop the real request, check the
// Chromium error, and substitute only its reported reason for the fixture. Other
// failures, such as an aborted navigation, reach the fixture as they are.
function simulateNetworkChange(page: Page, path: string) {
  const failures: string[] = [];
  page.prependListener('requestfailed', (request) => {
    if (new URL(request.url()).pathname !== path) return;
    const { errorText } = request.failure()!;
    failures.push(errorText);
    if (errorText === 'net::ERR_INTERNET_DISCONNECTED')
      request.failure = () => ({ errorText: 'net::ERR_NETWORK_CHANGED' });
  });
  return failures;
}

for (const path of ['/src/main.tsx', '/settings/account']) {
  test(`a raw goto recovers when a network change drops ${path}`, async ({ page }) => {
    await signUp(page);
    const failures = simulateNetworkChange(page, path);
    // A one-shot route disables interception mid-load, which can strand another
    // Vite import in Chromium and prevent the first goto from reaching 'load'.
    await page.route(`**${path}`, (route) =>
      failures.length ? route.continue() : route.abort('internetdisconnected'),
    );
    await page.goto('/settings/account');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  });
}

test('a late startup import can still restart a blank tab after load', async ({ context }) => {
  const tab = await context.newPage();
  const failures = simulateNetworkChange(tab, '/late.js');
  let loads = 0;
  await tab.route('**/late', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: ++loads === 1 ? '<div id="root"></div>' : '<div id="root">Recovered</div>',
    }),
  );
  await tab.route('**/late.js', (route) => route.abort('internetdisconnected'));
  await tab.goto('/late');
  await tab.evaluate(() => {
    const script = document.createElement('script');
    script.type = 'module';
    script.src = '/late.js';
    document.head.append(script);
  });
  await expect(tab.locator('#root')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

// Once per tab, the router answers a lazy module that fails by reloading the page itself. The
// next one leaves the app's error screen, which names the route's module even if the network
// change dropped one that it imports.
for (const lazy of [
  '/src/routes/_app/settings/shortcuts.tsx?tsr-split=component',
  '/src/components/KeyboardShortcuts/ShortcutSettings.tsx',
]) {
  test(`the app's error screen recovers after a network change drops ${lazy}`, async ({ page }) => {
    await signUp(page);
    const failures = simulateNetworkChange(page, lazy.split('?')[0]!);
    let drop = false;
    await page.route(
      (url) => url.pathname + url.search === lazy,
      (route) => {
        if (!drop) return route.continue();
        drop = false;
        return route.abort('internetdisconnected');
      },
    );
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

const EDITOR = '/src/components/DescriptionEditor/DescriptionEditor.tsx';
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
  await page.route(`**${EDITOR}`, (route) =>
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
  const failures = simulateNetworkChange(page, '/late.js');
  await page.route('**/late.js', (route) => route.abort('internetdisconnected'));
  await page.evaluate(() => import(`${location.origin}/late.js`).catch(() => {}));
  await expect.poll(() => failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  // Several of the fixture's looks at the page.
  await page.waitForTimeout(1_000);
}

test('a missing module keeps its error screen, even beside a dropped one', async ({ page }) => {
  await signUp(page);
  await page.route('**/src/routes/_app.tsx?tsr-split=component', (route) =>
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

test('a dropped data request and a deliberately disconnected script leave the load alone', async ({
  page,
}) => {
  const failures = simulateNetworkChange(page, '/api/probe');
  let loads = 0;
  await page.route('**/probe', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<div id="root">${++loads}</div>
      <script>
        const xhr = new XMLHttpRequest();
        xhr.open('GET', '/api/probe', false);
        try { xhr.send() } catch {}
      </script>
      <script src="/offline.js"></script>`,
    }),
  );
  await page.route('**/api/probe', (route) => route.abort('internetdisconnected'));
  await page.route('**/offline.js', (route) => route.abort('internetdisconnected'));
  await page.goto('/probe');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
  expect(loads).toBe(1);
});

test('a full load started by the app recovers a dropped document', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  await page.route('**/next', (route) =>
    failures.length
      ? route.fulfill({ contentType: 'text/html', body: 'Recovered' })
      : route.abort('internetdisconnected'),
  );
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await expect(page.locator('body')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

// The fixture restarts this load itself, outside any test call: its errors must never
// reach the test, which only waits for the page.
test('an aborted recovery reload is retried rather than failing the test', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  let loads = 0;
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  await page.route('**/next', (route) => {
    if (++loads === 1) return route.abort('internetdisconnected');
    if (loads === 2) return route.abort('aborted');
    return route.fulfill({ contentType: 'text/html', body: 'Recovered' });
  });
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await expect(page.locator('body')).toHaveText('Recovered');
  expect(failures).toEqual(['net::ERR_INTERNET_DISCONNECTED', 'net::ERR_ABORTED']);
});

test('a goto the test starts takes over from a recovery under way', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/next');
  const moduleFailures = simulateNetworkChange(page, '/other.js');
  let nextLoads = 0;
  let otherLoads = 0;
  let recovering!: () => void;
  const recoveryStarted = new Promise<void>((resolve) => {
    recovering = resolve;
  });
  await page.route('**/start', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
  );
  // Hold the recovery's reload until the test's own goto replaces it.
  await page.route('**/next', (route) => {
    if (++nextLoads === 1) return route.abort('internetdisconnected');
    recovering();
  });
  await page.route('**/other', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<div id="root"></div><script type="module" src="/other.js"></script>',
    }),
  );
  // The test's load must still see its own dropped module once the recovery is gone.
  await page.route('**/other.js', (route) =>
    ++otherLoads === 1
      ? route.abort('internetdisconnected')
      : route.fulfill({
          contentType: 'text/javascript',
          body: 'document.querySelector("#root").textContent = "Recovered";',
        }),
  );
  await page.goto('/start');
  await page.getByRole('link', { name: 'Next' }).click();
  await recoveryStarted;
  await page.goto('/other');
  await expect(page.locator('#root')).toHaveText('Recovered');
  expect(otherLoads).toBe(2);
  expect(nextLoads).toBe(2);
  expect(failures[0]).toBe('net::ERR_INTERNET_DISCONNECTED');
  expect(moduleFailures).toEqual(['net::ERR_INTERNET_DISCONNECTED']);
});

// The fixture pauses before it loads the page again. A module lost meanwhile must not start a
// recovery of its own, which would reload over that load.
test('a module dropped between two attempts does not start a second reload', async ({ page }) => {
  const failures = simulateNetworkChange(page, '/first.js');
  const lateFailures = simulateNetworkChange(page, '/late.js');
  await page.route('**/twice', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: failures.length
        ? '<div id="root">Recovered</div>'
        : `<div id="root"></div><script type="module" src="/first.js"></script>
          <script>onload = () => setTimeout(() => import('/late.js').catch(() => {}), 100)</script>`,
    }),
  );
  await page.route('**/*.js', (route) => route.abort('internetdisconnected'));
  const loads = countLoads(page);
  await page.goto('/twice');
  await expect(page.locator('#root')).toHaveText('Recovered');
  // Several of the fixture's looks at the page.
  await page.waitForTimeout(1_000);
  expect(failures).toHaveLength(1);
  expect(lateFailures).toHaveLength(1);
  expect(loads()).toBe(2);
});

/**
 * Drops every request for the path from the first one until `ms` later, as a stack starting on
 * the host does: it changes the network again and again for several seconds.
 */
async function dropFor(page: Page, path: string, ms: number) {
  const failures = simulateNetworkChange(page, path);
  let end: number | undefined;
  await page.route(`**${path}`, (route) => {
    end ??= Date.now() + ms;
    return Date.now() < end ? route.abort('internetdisconnected') : route.fallback();
  });
  return failures;
}

const BURST_MS = 10_000;

for (const path of ['/src/main.tsx', '/settings/account']) {
  test(`a raw goto outlasts a burst of network changes that keeps dropping ${path}`, async ({
    page,
  }) => {
    await signUp(page);
    const failures = await dropFor(page, path, BURST_MS);
    await page.goto('/settings/account');
    await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    expect(failures.length).toBeGreaterThan(3);
  });
}

for (const [kind, path] of [
  ['document', '/next'],
  ['module', '/next.js'],
] as const) {
  test(`a full load started by the app outlasts a burst that keeps dropping its ${kind}`, async ({
    page,
  }) => {
    await page.route('**/start', (route) =>
      route.fulfill({ contentType: 'text/html', body: '<a href="/next">Next</a>' }),
    );
    await page.route('**/next', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/next.js"></script>',
      }),
    );
    await page.route('**/next.js', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: 'document.querySelector("#root").textContent = "Recovered";',
      }),
    );
    const failures = await dropFor(page, path, BURST_MS);
    await page.goto('/start');
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page.locator('#root')).toHaveText('Recovered', { timeout: APP_LOAD_TIMEOUT });
    expect(failures.length).toBeGreaterThan(3);
  });

  test(`a goto whose ${kind} is always dropped fails before the test runs out of time`, async ({
    page,
  }) => {
    // Less than the fixture keeps trying for, as in a test whose earlier loads took long.
    test.setTimeout(15_000);
    await page.route('**/next', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<div id="root"></div><script type="module" src="/next.js"></script>',
      }),
    );
    const failures = await dropFor(page, path, Number.POSITIVE_INFINITY);
    await expect(page.goto('/next')).rejects.toThrow(
      /^App load still dropped by net::ERR_NETWORK_CHANGED after 20 s \(\d+ attempts\)/,
    );
    expect(failures.length).toBeGreaterThan(3);
    // The time spent trying again is not kept.
    expect(test.info().timeout).toBeLessThan(15_000 + 25_000);
  });
}

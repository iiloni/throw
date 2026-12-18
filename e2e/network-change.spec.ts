import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, signUp } from './helpers';

test.beforeEach(({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Chromium reports net::ERR_NETWORK_CHANGED.');
});

// Playwright cannot abort with NetworkChanged. Drop the real request, check the
// Chromium error, and substitute only its reported reason for the fixture.
function simulateNetworkChange(page: Page, path: string) {
  const failures: string[] = [];
  page.prependListener('requestfailed', (request) => {
    if (new URL(request.url()).pathname !== path) return;
    failures.push(request.failure()!.errorText);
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

import { type BrowserContext, test as base, type Page, type Response } from '@playwright/test';

export type * from '@playwright/test';
export { expect } from '@playwright/test';

// The app retries its own data requests.
const dataRequests = new Set(['fetch', 'xhr', 'eventsource', 'websocket']);

/**
 * Docker adding or removing another stack's network changes the host's addresses.
 * Chromium drops in-flight requests together. A lost document rejects goto, but a
 * lost module lets it resolve with a blank page: even the error UI needs those imports.
 */
function recoverLoads(page: Page) {
  let loading: { dropped?: 'document' | 'asset' } | undefined;

  // Chromium can commit its error page *after* goto rejects, interrupting an
  // immediate retry. Wait for it before issuing another navigation.
  const errorPage = () => page.waitForURL('chrome-error://chromewebdata/');

  page.on('requestfailed', async (request) => {
    if (
      request.failure()?.errorText !== 'net::ERR_NETWORK_CHANGED' ||
      dataRequests.has(request.resourceType()) ||
      request.frame() !== page.mainFrame()
    )
      return;

    if (loading) {
      if (request.isNavigationRequest()) loading.dropped = 'document';
      else loading.dropped ??= 'asset';
      return;
    }

    // A startup import can outlast the load event. Also cover full loads the app
    // starts itself (e.g. sign-in). Never restart a running app under a test.
    if (request.isNavigationRequest()) {
      if (request.method() !== 'GET') return;
      await errorPage();
      if (!page.isClosed()) await page.reload();
    } else {
      const blank = await page
        .evaluate(() => navigator.onLine && !!document.querySelector('#root:empty'))
        .catch(() => false);
      if (blank && !loading && !page.isClosed()) await page.reload();
    }
  });

  async function load(navigate: () => Promise<Response | null>) {
    try {
      for (let attempt = 1; ; attempt++) {
        loading = {};
        let response: Response | null;
        try {
          response = await navigate();
        } catch (error) {
          if (loading.dropped !== 'document' || attempt === 3) throw error;
          await errorPage();
          continue;
        }
        if (!loading.dropped) return response;
        if (attempt === 3)
          throw new Error('App load dropped three times by net::ERR_NETWORK_CHANGED');
      }
    } finally {
      loading = undefined;
    }
  }

  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  page.goto = (...args) => load(() => goto(...args));
  page.reload = (...args) => load(() => reload(...args));
}

// Include the extra tabs and separate devices tests create with browser.newContext().
export const test = base.extend({
  browser: async ({ browser }, use) => {
    const watch = (context: BrowserContext) => context.on('page', recoverLoads);
    if (browser.browserType().name() === 'chromium') browser.on('context', watch);
    await use(browser);
    browser.off('context', watch);
  },
});

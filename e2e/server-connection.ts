import type { BrowserContext, Page, Request } from './fixtures';

const API = '**/api/**';

const pagesOf = (target: Page | BrowserContext) => ('pages' in target ? target.pages() : [target]);

/** How long a page asks for nothing before it counts as loaded. */
const QUIET_MS = 100;

/** Waits until the page has nothing left to do, and then a moment for what it does off its thread. */
const settled = (page: Page) =>
  page.evaluate(
    (ms) => new Promise<void>((resolve) => requestIdleCallback(() => setTimeout(resolve, ms))),
    QUIET_MS,
  );

/**
 * Waits until the page has what it is loading besides data. Ending a request for a module breaks
 * that module for as long as the page lives: Chromium does not ask for it again.
 */
async function modulesLoaded(page: Page) {
  const seen = new Set<Request>();
  // What a module imports is asked for only once it has been read, which takes a slow page a while.
  // So nothing under way does not mean loaded before the page has also been quiet.
  for (let isQuiet = false; ; ) {
    const loading = (await page.requests()).filter(
      (request) => !seen.has(request) && !new URL(request.url()).pathname.startsWith('/api/'),
    );
    if (!loading.length && isQuiet) return;
    for (const request of loading) seen.add(request);
    // One that failed has no response.
    await Promise.all(loading.map(async (request) => (await request.response())?.finished()));
    await settled(page);
    isQuiet = true;
  }
}

/**
 * Ends the requests that are open, as a lost connection does: `fetch` fails with a `TypeError`.
 * `page.route` and `context.setOffline` leave them open, and a production build keeps one per table
 * for up to 20 seconds, which still brings the next change of another device.
 */
export async function endOpenRequests(target: Page | BrowserContext) {
  await Promise.all(
    pagesOf(target).map(async (page) => {
      await modulesLoaded(page);
      await page.evaluate(() => window.stop());
    }),
  );
}

/**
 * Stands between the app and the server, for one tab or for all tabs of a context, also through a
 * reload. The browser itself stays online: `navigator.onLine` does not change and no event says that
 * the server is gone. `page.request` is the test's own and always gets through. A `page.route` that
 * is added later goes first, so it has to `fallback()` for what it does not answer itself.
 *
 * `url` narrows what `down` keeps from the server. The requests that are open end either way.
 */
export async function serverConnection(target: Page | BrowserContext, url = API) {
  // It stays in place and lets everything through once the server is back. Removing the last route
  // turns Chromium's interception off, which can leave a page that is loading without a module.
  let isDown = false;
  await target.route(url, (route) =>
    isDown ? route.abort('connectionrefused') : route.fallback(),
  );
  return {
    /** Once this resolves, nothing from the server reaches the app any more. */
    async down() {
      isDown = true;
      await endOpenRequests(target);
    },
    /**
     * Without `online` the app has to find out by itself, as when only the server was gone. With it
     * the browser says that its connection is back, which has the app try again at once.
     */
    async up({ online = false } = {}) {
      isDown = false;
      if (!online) return;
      await Promise.all(
        pagesOf(target).map((page) =>
          page.evaluate(() => window.dispatchEvent(new Event('online'))),
        ),
      );
    },
  };
}

/** Cuts the app off from the server now, until `up`. */
export async function cutOffServer(target: Page | BrowserContext, url = API) {
  const server = await serverConnection(target, url);
  await server.down();
  return server;
}

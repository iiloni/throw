import { type BrowserContext, expect, type Page, type Route } from './fixtures';
import { APP_LOAD_TIMEOUT, OWN_ANSWER } from './helpers';

export const waitForFilesSync = (page: Page) =>
  expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { attachmentsCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          return attachmentsCollection.isReady() as boolean;
        }),
      { timeout: 2 * APP_LOAD_TIMEOUT },
    )
    .toBe(true);

/** Cuts the page off from the server, as a lost connection does. */
export async function connection(target: Page | BrowserContext) {
  let isDown = false;
  await target.route('**/api/**', (route) =>
    isDown ? route.abort('connectionrefused') : route.fallback(),
  );
  return {
    down: () => {
      isDown = true;
    },
    up: async (page: Page) => {
      isDown = false;
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
    },
  };
}

/** Holds back the bytes of files on their way to the server. */
export async function holdUploads(target: Page | BrowserContext) {
  const held: Route[] = [];
  let isHolding = true;
  await target.route('**/api/attachments/*/content', (route) => {
    if (!isHolding || route.request().method() !== 'PUT') return route.fallback();
    held.push(route);
  });
  return {
    held,
    release: () => {
      isHolding = false;
    },
  };
}

/** Refuses to take files, as a server without room for them does. */
export async function refuseFiles(page: Page, status: number, code: string) {
  let isRefusing = true;
  await page.route('**/api/attachments', (route) =>
    isRefusing
      ? route.fulfill({ status, headers: OWN_ANSWER, json: { error: `No: ${code}`, code } })
      : route.fallback(),
  );
  return () => {
    isRefusing = false;
  };
}

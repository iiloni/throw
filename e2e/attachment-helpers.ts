import { workspaceFixture } from './board-helpers';
import { type BrowserContext, expect, type Page, type Route } from './fixtures';
import { APP_LOAD_TIMEOUT, OWN_ANSWER, waitForDeviceSync } from './helpers';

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

export type Sample = { name: string; mimeType: string; buffer: Buffer };

/** A small picture, made by the browser so that it can draw it. */
export async function picture(
  page: Page,
  name: string,
  color = 'teal',
  { width, height } = { width: 80, height: 60 },
): Promise<Sample> {
  const base64 = await page.evaluate(
    ({ color, width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d')!;
      context.fillStyle = color;
      context.fillRect(0, 0, width, height);
      return canvas.toDataURL('image/png').split(',')[1]!;
    },
    { color, width, height },
  );
  return { name, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

export async function openTask(page: Page) {
  const fixture = await workspaceFixture(page);
  await waitForDeviceSync(page);
  await waitForFilesSync(page);
  await page.getByRole('article', { name: /Bake bread$/ }).click();
  await expect(control(page)).toBeVisible();
  return { ...fixture, taskId: fixture.ids['Bake bread']! };
}

export const control = (page: Page) =>
  page.locator('[data-task-drawer]').getByRole('button', { name: 'Attach files' });
export const section = (page: Page) => page.getByRole('region', { name: 'Files', exact: true });

/** Opens the system's picker with `open`, and picks files in it. */
export async function choose(page: Page, open: () => Promise<void>, files: Sample[]) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), open()]);
  await chooser.setFiles(files);
}

/** Attaches files from the dock: at once with a mouse, through a panel with a finger. */
export async function attach(page: Page, isMobile: boolean, files: Sample[]) {
  if (isMobile) await control(page).click();
  await choose(
    page,
    () =>
      isMobile
        ? page.getByRole('button', { name: 'Files', exact: true }).click()
        : control(page).click(),
    files,
  );
}

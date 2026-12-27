import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync } from './helpers';
import { cutOffServer } from './server-connection';

/**
 * Asks for the next change to the tasks, which the server answers only once there is one, or after
 * 20 seconds. The app of a production build always has such a request open for every table. That of
 * the development server asks again and again instead (ADR 0007), so this makes one.
 */
const askForNextChange = (page: Page, headers: Record<string, string>) =>
  page.evaluate(async (headers) => {
    const query = new URLSearchParams({ offset: '-1' });
    const ask = () => fetch(`/api/shapes/tasks?${query}`, { headers, cache: 'no-store' });
    for (let caughtUp = false; !caughtUp; ) {
      const response = await ask();
      await response.text();
      if (!response.ok) throw new Error(`The tasks were answered with ${response.status}`);
      query.set('handle', response.headers.get('electric-handle')!);
      query.set('offset', response.headers.get('electric-offset')!);
      caughtUp = response.headers.has('electric-up-to-date');
    }
    query.set('live', 'true');
    const done = (nextChange: string) => Object.assign(window, { nextChange });
    done('waiting');
    ask()
      .then((response) => response.text())
      .then(done, (error: Error) => done(error.name));
  }, headers);

const nextChange = (page: Page) =>
  page.evaluate(() => (window as unknown as { nextChange: string }).nextChange);

test('nothing gets through once the server is cut off, not even over an open request', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The connection does not depend on the layout.');
  const { headers, ids } = await workspaceFixture(page);
  const id = ids['Bake bread']!;
  await waitForDeviceSync(page);
  await askForNextChange(page, headers);
  await page.waitForTimeout(500);
  expect(await nextChange(page)).toBe('waiting');

  const server = await cutOffServer(page);
  await expect.poll(() => nextChange(page)).toBe('TypeError');
  // The browser has its connection, and another device goes on.
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  const renamed = await page.request.patch(`/api/tasks/${id}`, {
    headers,
    data: {
      changeId: crypto.randomUUID(),
      changes: { title: { before: 'Bake bread', after: 'Bake rye' } },
    },
  });
  expect(renamed.ok()).toBe(true);
  await expect.poll(async () => (await taskRow(page, headers, id))?.title).toBe('Bake rye');
  // Longer than the app needs for a change while it has the server.
  await page.waitForTimeout(3000);
  await expect(card(page, 'Bake bread')).toBeVisible();

  await server.up();
  await expect(card(page, 'Bake rye')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

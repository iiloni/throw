import { card, workspaceFixture } from './board-helpers';
import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync } from './helpers';

test('a table that has waited long for the server syncs as soon as another gets through', async ({
  page,
}) => {
  test.slow();
  // Waits between tries are random. At their longest, the one after the fifth failure is 16 seconds
  // in Electric's client and 10 in the app's own.
  await page.addInitScript(() => {
    Math.random = () => 0.999;
  });
  const fixture = await workspaceFixture(page);
  await waitForDeviceSync(page);
  const refused = { tasks: false, projects: false };
  let failures = 0;
  await page.route(/\/api\/shapes\/(tasks|projects)\b/, async (route) => {
    const shape = route.request().url().includes('/shapes/tasks') ? 'tasks' : 'projects';
    if (!refused[shape]) return route.fallback();
    if (shape === 'tasks') failures += 1;
    // One failed try is enough for the projects, which are away only for a moment.
    else refused.projects = false;
    await route.abort('connectionrefused');
  });
  refused.tasks = true;
  await expect.poll(() => failures, { timeout: APP_LOAD_TIMEOUT }).toBe(5);
  refused.tasks = false;
  const id = fixture.ids['Bake bread']!;
  const renamed = await page.request.patch(`/api/tasks/${id}`, {
    headers: fixture.headers,
    data: {
      changeId: crypto.randomUUID(),
      changes: { title: { before: 'Bake bread', after: 'Bake rolls' } },
    },
  });
  expect(renamed.ok()).toBeTruthy();
  expect(await renamed.json()).toMatchObject({ refused: [] });
  refused.projects = true;
  await expect.poll(() => refused.projects).toBe(false);
  await page.waitForResponse((response) => response.url().includes('/api/shapes/projects'));
  await expect(card(page, 'Bake rolls')).toBeVisible();
});

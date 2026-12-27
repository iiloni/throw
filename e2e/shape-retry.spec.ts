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
  const { headers } = fixture;
  const rename = async (before: string, after: string) => {
    const renamed = await page.request.patch(`/api/tasks/${fixture.ids[before]!}`, {
      headers,
      data: { changeId: crypto.randomUUID(), changes: { title: { before, after } } },
    });
    expect(renamed.ok()).toBeTruthy();
    expect(await renamed.json()).toMatchObject({ refused: [] });
  };
  refused.tasks = true;
  // A production build's request stays open for up to 20 seconds. A change ends it at once, and the
  // next one is refused.
  await rename('Simmer stock', 'Simmer broth');
  await expect.poll(() => failures, { timeout: APP_LOAD_TIMEOUT }).toBe(5);
  refused.tasks = false;
  await rename('Bake bread', 'Bake rolls');
  refused.projects = true;
  const back = page.waitForResponse(
    (response) => !refused.projects && response.url().includes('/api/shapes/projects'),
  );
  const renameProject = async (name: string) => {
    const project = await page.request.patch(`/api/projects/${fixture.projectIds.Garden!}`, {
      headers,
      data: { name },
    });
    expect(project.ok()).toBeTruthy();
  };
  // The first ends the request that is open, and the second has the one after the failure answered.
  await renameProject('Orchard');
  await expect.poll(() => refused.projects).toBe(false);
  await renameProject('Grove');
  await back;
  await expect(card(page, 'Bake rolls')).toBeVisible();
});

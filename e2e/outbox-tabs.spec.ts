import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, type Route, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForDeviceSync, waitForQueuedWrites } from './helpers';

// Tabs share one outbox per account (ADR 0002). What they do with it does not depend on layout.
test.skip(({ isMobile }) => isMobile, 'The outbox does not depend on the layout.');

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

const syncStatus = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
    return getSyncStatus() as { pending: number; offline: boolean; sharedTab: boolean };
  });

async function openSecondTab(page: Page, title: string) {
  const tab = await page.context().newPage();
  await tab.goto(page.url());
  await expect(card(tab, title)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await waitForDeviceSync(tab);
  expect((await syncStatus(tab)).sharedTab).toBe(true);
  return tab;
}

test('a tab that closes leaves the outbox to the next, which sends each change once', async ({
  page,
  context,
}) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const second = await openSecondTab(page, 'Bake bread');

  // The first request reaches the server, but its tab closes before the answer.
  let arrived = () => {};
  const sending = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let held: Route | undefined;
  const sent: string[] = [];
  await context.route(`**/api/tasks/${id}`, async (route) => {
    const { changes } = route.request().postDataJSON() as {
      changes?: { title?: { after: string } };
    };
    if (changes?.title) sent.push(changes.title.after);
    if (held) return route.continue();
    held = route;
    await route.fetch();
    arrived();
  });
  await rename(page, id, 'First');
  await rename(page, id, 'Second');
  await sending;
  await waitForQueuedWrites(page);
  await page.close();

  await expect
    .poll(async () => (await taskRow(second, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Second');
  await expect(card(second, 'Second')).toBeVisible();
  // Once each, in order, besides the one whose answer was lost.
  expect(sent).toEqual(['First', 'First', 'Second']);
  await expect.poll(() => syncStatus(second)).toMatchObject({ pending: 0, sharedTab: false });
});

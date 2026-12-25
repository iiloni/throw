import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

// Something in front of the server can refuse a change that the server never saw (ADR 0002).

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

const pending = (page: Page) =>
  page.evaluate(async () => {
    const { getSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
    return getSyncStatus().pending as number;
  });

/** Has the outbox try again now, as returning to the app does, rather than after its wait. */
const retry = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

const unsaved = (page: Page) => page.getByText('A change could not be saved');

const proxyAnswers = [400, 403, 404, 413].flatMap((status) => [
  { status, contentType: 'text/html', body: `<html><h1>${status}</h1>nginx</html>` },
  { status, contentType: 'application/json', body: '{"message":"Request blocked"}' },
  // Only the missing mark tells this one from a refusal of the server's.
  { status, contentType: 'application/json', body: '{"error":"Request blocked"}' },
]);

test('a change that a proxy refuses is kept, and sent once it lets it through', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  let answered = 0;
  await page.route(`**/api/tasks/${id}`, (route) => {
    const answer = proxyAnswers[answered];
    if (!answer) return route.continue();
    answered += 1;
    return route.fulfill(answer);
  });
  await rename(page, id, 'Bake rye');
  for (let count = 1; count <= proxyAnswers.length; count += 1) {
    await expect.poll(() => answered).toBeGreaterThanOrEqual(count);
    await expect(card(page, 'Bake rye')).toBeVisible();
    expect(await pending(page)).toBe(1);
    await retry(page);
  }
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Bake rye');
  await expect.poll(() => pending(page)).toBe(0);
  await expect(unsaved(page)).toBeHidden();
});

test('a released server that does not mark its answers can still refuse a change', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  await page.route(/\/api\/(compatibility|tasks)/, async (route) => {
    const response = await route.fetch();
    const { 'x-throw-protocol': mark, ...headers } = response.headers();
    expect(mark).toBe('1');
    await route.fulfill({ response, headers });
  });
  const fixture = await workspaceFixture(page);
  const bread = fixture.ids['Bake bread']!;
  // What a proxy says without a reason is no refusal here either.
  let answered = 0;
  await page.route(`**/api/tasks/${bread}`, (route) => {
    answered += 1;
    if (answered > 1) return route.fallback();
    return route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
  });
  await rename(page, bread, 'Bake rye');
  await expect.poll(() => answered).toBeGreaterThan(1);
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, bread))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Bake rye');
  await expect(unsaved(page)).toBeHidden();

  // The server's own refusal, of a task that nobody has, does not hold up the next change.
  await page.evaluate(async () => {
    const { tasksCollection, write } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    const [task] = [...tasksCollection.values()];
    write(() =>
      tasksCollection.insert({ ...task, id: crypto.randomUUID(), parentId: crypto.randomUUID() }),
    ).isPersisted.promise.catch(() => {});
  });
  await rename(page, bread, 'Bake a loaf');
  await expect(unsaved(page)).toBeVisible();
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, bread))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Bake a loaf');
  await expect.poll(() => pending(page)).toBe(0);
});

test('a blocked change says so, and can be discarded to send the ones after it', async ({
  page,
}) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const bread = fixture.ids['Bake bread']!;
  const stock = fixture.ids['Simmer stock']!;
  await page.route(`**/api/tasks/${bread}`, (route) =>
    route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Request blocked</h1>' }),
  );
  await rename(page, bread, 'Bake <script>');
  await rename(page, stock, 'Simmer broth');
  await expect(page.getByRole('status').filter({ hasText: 'Blocked · 2 unsaved' })).toBeVisible();
  await page.getByRole('button', { name: 'Details' }).click();
  const details = page.getByRole('dialog', { name: 'Blocked change' });
  await expect(details).toContainText('Task “Bake <script>”');
  await details.getByRole('button', { name: 'Discard change…' }).click();
  await expect(details).toContainText('cannot be brought back');
  await details.getByRole('button', { name: 'Discard', exact: true }).click();

  await expect(card(page, 'Bake bread')).toBeVisible();
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, stock))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Simmer broth');
  await expect(details).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Blocked' })).toBeHidden();
  await expect.poll(() => pending(page)).toBe(0);
  await expect(unsaved(page)).toBeHidden();
});

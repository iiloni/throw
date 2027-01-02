import { API_PROTOCOL_HEADER } from '../packages/shared/src/protocol';
import { card, taskRow, workspaceFixture } from './board-helpers';
import { isProductionBuild } from './builds';
import { type BrowserContext, expect, type Page, type Request, test } from './fixtures';
import { APP_LOAD_TIMEOUT, beginSignOut, waitForDeviceSync, waitForQueuedWrites } from './helpers';
import { cutOffServer, endOpenRequests, serverConnection } from './server-connection';

// The server goes away and comes back while the device keeps its connection, as when the server or
// its proxy restarts: no `online` event ends the outbox's wait (ADR 0002).

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

/** How often the outbox has tried the first change in it. */
const tries = (page: Page, userId: string) =>
  page.evaluate(async (name) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const values = await new Promise<string[]>((resolve, reject) => {
        const request = database.transaction('transactions').objectStore('transactions').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return Math.max(0, ...values.map((value) => Number(JSON.parse(value).retryCount) || 0));
    } finally {
      database.close();
    }
  }, `throw-outbox-${userId}`);

/** The titles that a request gives a task, if that is what it does. */
const titleSent = (request: Request) =>
  request.method() === 'PATCH' && request.url().includes('/api/tasks/')
    ? [String(request.postDataJSON().changes.title.after)]
    : [];

const unsaved = (page: Page, text: string | RegExp) =>
  page.getByRole('status').filter({ hasText: text });

/** How many tables a page reads at least from this server, whatever it shows. */
const TABLES = 19;

/**
 * Follows what a page asks for its tables, from before it opens. The result waits until the server holds
 * a request for each. One that is cut off before it has all its rows asks for those again, which is
 * answered at once, so without this a test would only sometimes be about a page that is up to date.
 */
function followTables(page: Page) {
  const isHeld = new Map<string, boolean>();
  page.on('request', (request) => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.startsWith('/api/shapes/')) isHeld.set(pathname, searchParams.has('live'));
  });
  return async () => {
    // The development server's app has none held.
    if (!isProductionBuild) return;
    const held = () => [...isHeld.values()].filter(Boolean).length;
    await expect
      .poll(() => (held() === isHeld.size ? held() : 0), { timeout: APP_LOAD_TIMEOUT })
      .toBeGreaterThanOrEqual(TABLES);
  };
}

/** As `serverConnection`, but only the server's database goes away: the check is still answered. */
async function databaseConnection(context: BrowserContext) {
  let isDown = false;
  await context.route('**/api/**', (route) =>
    isDown && !route.request().url().endsWith('/api/compatibility')
      ? route.fulfill({
          status: 500,
          headers: { [API_PROTOCOL_HEADER]: '1' },
          json: { error: 'Internal server error' },
        })
      : route.fallback(),
  );
  return {
    async down() {
      isDown = true;
      await endOpenRequests(context);
    },
    async up() {
      isDown = false;
    },
  };
}

const DATABASE = 'the server’s database';
for (const server of ['this server', 'an older server', DATABASE])
  test(`changes are sent once, in order and soon after ${server} is back`, async ({
    page,
    context,
    isMobile,
  }) => {
    test.skip(isMobile && server !== 'this server', 'The outbox does not depend on the layout.');
    test.slow();
    const sent: string[] = [];
    let firstSentAt = 0;
    await context.route('**/api/**', async (route) => {
      sent.push(...titleSent(route.request()));
      if (sent.length > 0) firstSentAt ||= Date.now();
      if (server !== 'an older server' || !route.request().url().endsWith('/api/compatibility'))
        return route.fallback();
      // One from before optional features and the mark on its answers.
      const response = await route.fetch();
      const { 'x-throw-protocol': _, ...headers } = response.headers();
      const { min, max } = await response.json();
      return route.fulfill({ status: 200, headers, json: { min, max } });
    });
    // The last route goes first, so the one above only sees what reaches the server.
    const connection = await (server === DATABASE ? databaseConnection : serverConnection)(context);
    const tablesHeld = followTables(page);
    const fixture = await workspaceFixture(page);
    // A tab without the outbox, which must not send what waits in it.
    const second = await context.newPage();
    await second.goto(page.url());
    await expect(card(second, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await page.bringToFront();
    await waitForDeviceSync(page);
    // For the others the check tells, and an older server lacks some of the tables.
    if (server === DATABASE) await tablesHeld();
    await connection.down();
    await rename(page, fixture.ids['Bake bread']!, 'Bake rye');
    await rename(page, fixture.ids['Simmer stock']!, 'Simmer broth');
    await expect(unsaved(page, 'Offline · 2 unsaved')).toBeVisible();
    // By itself the outbox now waits another 16 seconds or more.
    await expect.poll(() => tries(page, fixture.user.id), { timeout: 60_000 }).toBe(5);

    const backAt = Date.now();
    await connection.up();
    // The tables wait at most ten seconds between tries, and here each fails at once.
    await expect.poll(() => sent.length, { timeout: 13_000, intervals: [50] }).toBeGreaterThan(0);
    // For a run with `--reporter=json`.
    const seconds = ((firstSentAt - backAt) / 1000).toFixed(2);
    test.info().annotations.push({ type: 'seconds to the first change', description: seconds });
    for (const [task, title] of [
      ['Bake bread', 'Bake rye'],
      ['Simmer stock', 'Simmer broth'],
    ] as const)
      await expect
        .poll(async () => (await taskRow(page, fixture.headers, fixture.ids[task]!))?.title)
        .toBe(title);
    await expect(unsaved(page, /Offline|unsaved/)).toBeHidden();
    await expect(card(second, 'Simmer broth')).toBeVisible();
    expect(sent).toEqual(['Bake rye', 'Simmer broth']);
  });

for (const arrives of ['late', 'at once'] as const)
  test(`a change that gets no answer holds nothing up, also if it arrives ${arrives}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile && arrives !== 'late', 'The outbox does not depend on the layout.');
    test.slow();
    const { headers, ids } = await workspaceFixture(page);
    const [bread, stock] = [ids['Bake bread']!, ids['Simmer stock']!];
    const titles = async () => [
      (await taskRow(page, headers, bread))?.title,
      (await taskRow(page, headers, stock))?.title,
    ];
    await waitForDeviceSync(page);
    let isAway = false;
    const sent: string[] = [];
    const answers: unknown[] = [];
    let deliver = async (): Promise<unknown> => null;
    // Not `cutOffServer`, which would end the change that has to stay open. A table's request that is open
    // as the server goes may still get its answer, which is too early to give the change up.
    await page.route('**/api/**', async (route) => {
      if (isAway) return route.abort('connectionrefused');
      const request = route.request();
      const title = titleSent(request);
      sent.push(...title);
      if (title.length === 0) return route.fallback();
      if (sent.length > 1) {
        const response = await route.fetch();
        answers.push(await response.json());
        return route.fulfill({ response });
      }
      // The server vanishes with the first change on its way, without closing the connection.
      isAway = true;
      const copy = { headers: await request.allHeaders(), data: request.postData() ?? '' };
      deliver = async () => (await page.request.patch(request.url(), copy)).json();
      if (arrives === 'at once') answers.push(await deliver());
    });
    await rename(page, bread, 'Bake rye');
    await rename(page, stock, 'Simmer broth');
    await expect(unsaved(page, 'Offline · 2 unsaved')).toBeVisible({ timeout: 30_000 });
    isAway = false;
    // Within 40 seconds of when it left, the next answer to a table, and five seconds after that.
    await expect
      .poll(() => sent, { timeout: 90_000, intervals: [50] })
      .toEqual(['Bake rye', 'Bake rye', 'Simmer broth']);
    await expect(unsaved(page, /Offline|unsaved/)).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
    await expect.poll(titles).toEqual(['Bake rye', 'Simmer broth']);
    const changed = expect.objectContaining({ txid: expect.any(Number) });
    const hadIt = expect.objectContaining({ txid: null, appliedTxid: expect.any(Number) });
    expect(answers).toEqual(arrives === 'late' ? [changed, changed] : [changed, hadIt, changed]);

    await rename(page, bread, 'Bake buns');
    await expect.poll(titles).toEqual(['Bake buns', 'Simmer broth']);
    if (arrives === 'late') expect(await deliver()).toMatchObject({ txid: null });
    // Whatever that changed would stream before this does.
    await rename(page, stock, 'Simmer soup');
    await expect.poll(titles).toEqual(['Bake buns', 'Simmer soup']);
    await expect(card(page, 'Bake buns')).toBeVisible();
  });

// This one and the next need a table that asks every second, as only in development. A production
// build's request stays open for 20 seconds, so too few of them fail to cause what they look for.
test('a change that a proxy refuses is not sent over and over while a table fails', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  let asked = 0;
  // Every other time, so that it also gets through now and then.
  await page.route(/\/api\/shapes\/projects\b/, (route) => {
    asked += 1;
    return asked % 2 === 1 ? route.abort('connectionrefused') : route.fallback();
  });
  let sent = 0;
  await page.route(`**/api/tasks/${id}`, (route) => {
    sent += 1;
    return route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
  });
  await rename(page, id, 'Bake rye');
  await expect(unsaved(page, 'Blocked · 1 unsaved')).toBeVisible();
  await expect.poll(() => asked, { timeout: 40_000 }).toBeGreaterThanOrEqual(12);
  const counted = await tries(page, fixture.user.id);
  // By itself the outbox tries after 0, 1, 3, 7, 15 and 31 seconds, or a little later.
  expect(sent).toBeLessThanOrEqual(6);
  expect(counted).toBeLessThanOrEqual(6);
});

test('a change that a proxy refuses is not sent over and over while the server comes and goes', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const isAway = () => Math.floor(Date.now() / 1000) % 2 === 1;
  let returns = 0;
  let wasAway = false;
  await page.route('**/api/**', (route) => {
    if (isAway()) {
      wasAway = true;
      return route.abort('connectionrefused');
    }
    if (wasAway && route.request().url().endsWith('/api/compatibility')) {
      wasAway = false;
      returns += 1;
    }
    return route.fallback();
  });
  let sent = 0;
  await page.route(`**/api/tasks/${id}`, (route) => {
    sent += 1;
    return isAway()
      ? route.abort('connectionrefused')
      : route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' });
  });
  await rename(page, id, 'Bake rye');
  await expect(unsaved(page, /(Blocked|Offline) · 1 unsaved/)).toBeVisible();
  await page.waitForTimeout(40_000);
  expect(returns).toBeGreaterThanOrEqual(10);
  // About six tries of the outbox's own, and those of two returns.
  expect(sent).toBeLessThanOrEqual(10);
  test.info().annotations.push({ type: 'sends', description: `${sent} over ${returns} returns` });
});

test('nothing is sent for an account that signed out while the server was away', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const sent: string[] = [];
  await page.route('**/api/**', (route) => {
    sent.push(...titleSent(route.request()));
    return route.fallback();
  });
  // The last route goes first, so the one above only sees what reaches the server.
  const server = await cutOffServer(page);
  await rename(page, id, 'Bake rye');
  await waitForQueuedWrites(page);
  await expect(unsaved(page, 'Offline · 1 unsaved')).toBeVisible();
  await page.evaluate(async () => {
    const { signOutCurrentAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    void signOutCurrentAccount();
  });
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await server.up();
  await page.waitForTimeout(5000);
  expect(sent).toEqual([]);
  expect((await taskRow(page, fixture.headers, id))?.title).toBe('Bake bread');
});

test('what waits is not sent while the account signs out, and goes soon if it stays', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const sent: string[] = [];
  let answer = () => {};
  const answered = new Promise<void>((resolve) => {
    answer = resolve;
  });
  await page.route(`**/api/tasks/${id}`, async (route) => {
    sent.push(...titleSent(route.request()));
    await answered;
    return route.fallback();
  });
  await rename(page, id, 'Bake rye');
  await rename(page, id, 'Bake buns');
  await expect.poll(() => sent).toEqual(['Bake rye']);
  await waitForQueuedWrites(page);
  const signOut = await beginSignOut(page, fixture.user.id);
  answer();
  await expect.poll(async () => (await taskRow(page, fixture.headers, id))?.title).toBe('Bake rye');
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(3000);
  expect(sent).toEqual(['Bake rye']);
  await expect(card(page, 'Bake buns')).toBeVisible();

  // Its tab closes before it is done, so the account stays.
  await signOut.callOff();
  await expect.poll(() => sent, { timeout: 10_000 }).toEqual(['Bake rye', 'Bake buns']);
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title)
    .toBe('Bake buns');
  await expect(card(page, 'Bake buns')).toBeVisible();
});

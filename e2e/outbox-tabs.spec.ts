import { randomUUID } from 'node:crypto';
import { card, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, type Route, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  OWN_ANSWER,
  shapeRows,
  waitForDeviceSync,
  waitForQueuedWrites,
} from './helpers';
import { cutOffServer } from './server-connection';
import { serverSwitch } from './taken-helpers';

// Tabs share one outbox per account (ADR 0002).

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

/** What the device still keeps of an account: its SQLite files and its outbox. */
const leftOf = (page: Page, userId: string) =>
  page.evaluate(async (userId) => {
    const left: string[] = [];
    const root = await navigator.storage.getDirectory();
    for await (const name of root.keys()) if (name.startsWith(`throw-${userId}`)) left.push(name);
    for (const { name } of await indexedDB.databases())
      if (name === `throw-outbox-${userId}`) left.push(name);
    return left;
  }, userId);

/** Waits until no tab has the outbox. The browser lets go of a closed tab's lock a moment later. */
const lockFree = (page: Page, userId: string) =>
  expect
    .poll(() =>
      page.evaluate(async (lock) => {
        const { held = [] } = await navigator.locks.query();
        return held.some(({ name }) => name === lock);
      }, `throw-outbox-${userId}`),
    )
    .toBe(false);

/**
 * Waits until no tab has the account's files in use, and so they can be deleted. The browser lets
 * go of a closed tab's files a moment later. Only a file nobody uses can be opened exclusively.
 */
const filesFree = (page: Page, userId: string) =>
  expect
    .poll(() =>
      page.evaluate(async (prefix) => {
        const inUse: string[] = [];
        const root = await navigator.storage.getDirectory();
        for await (const [name, handle] of root.entries()) {
          if (!name.startsWith(prefix)) continue;
          try {
            await (await handle.createWritable({ mode: 'exclusive' })).abort();
          } catch (error) {
            inUse.push(`${name}: ${error}`);
          }
        }
        return inUse;
      }, `throw-${userId}`),
    )
    .toEqual([]);

/**
 * Waits until the device has stored the rows a board needs, which takes up to a few seconds after
 * they show. The database answers this once it has written what it was given before.
 */
const rowsStored = (page: Page) =>
  page.evaluate(async () => {
    const c = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    for (const collection of [
      c.workspacesCollection,
      c.projectsCollection,
      c.statusesCollection,
      c.tasksCollection,
    ])
      await collection.config.persistence.adapter.scanRows(collection.id);
  });

/**
 * Waits until a tab that signed out shows the login page. Its address changes first, and running
 * code in the tab fails while the page can still load again (`fixtures.ts`).
 */
async function loginShown(tab: Page) {
  await expect(tab).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
  await expect(tab.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
}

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
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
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

test('a change made just after another tab closed comes after what that tab left', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  const projectId = fixture.projectIds.Garden!;
  // The server applies a project's changes as they arrive. It refuses a task's that replaces
  // something else than what it has (ADR 0005).
  const renameBoth = (tab: Page, name: string) =>
    tab.evaluate(
      async ({ projectId, taskId, name }) => {
        const { updateProject } = await import(/* @vite-ignore */ '/src/lib/projects.ts');
        const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
        // Together, so that neither is made with what the other tab left already on screen.
        updateProject(projectId, { name });
        updateTask(taskId, { title: name });
      },
      { projectId, taskId, name },
    );
  const second = await openSecondTab(page, 'Bake bread');
  await cutOffServer(page);
  await renameBoth(page, 'Older');
  await waitForQueuedWrites(page);
  await page.close();
  const sent: string[] = [];
  second.on('request', (request) => {
    if (request.method() === 'PATCH' && request.url().endsWith(`/api/projects/${projectId}`))
      sent.push(request.postDataJSON().name);
  });
  await lockFree(second, fixture.user.id);
  expect((await syncStatus(second)).sharedTab).toBe(true);
  await renameBoth(second, 'Newer');

  await expect.poll(() => sent, { timeout: APP_LOAD_TIMEOUT }).toHaveLength(2);
  expect(sent).toEqual(['Older', 'Newer']);
  // Electric streams them a moment after the server has them.
  await expect
    .poll(async () => {
      const projects = await shapeRows(second.request, 'projects', fixture.headers);
      const task = await taskRow(second, fixture.headers, taskId);
      return [projects.find(({ id }) => id === projectId)?.name, task?.title];
    })
    .toEqual(['Newer', 'Newer']);
  await expect(card(second, 'Newer')).toBeVisible();
  await expect.poll(() => syncStatus(second)).toMatchObject({ pending: 0, sharedTab: false });
});

test('a change made just after another tab closed keeps what that tab changed in the same rows', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const reminders = () => shapeRows(page.context().request, 'reminders', fixture.headers);
  const edit = (tab: Page, title: string | null, startsAt: string | null) =>
    tab.evaluate(
      async ({ id, workspaceId, title, startsAt }) => {
        const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
        const { setReminder, snoozeReminder } = await import(
          /* @vite-ignore */ '/src/lib/reminders.ts'
        );
        updateTask(id, title ? { title } : { priority: 5 });
        if (startsAt)
          setReminder({ id, workspaceId }, { startsAt, timeZone: null, recurrence: null });
        else snoozeReminder(id, new Date('2099-01-03T08:00:00Z'));
      },
      { id, workspaceId: fixture.workspaceId, title, startsAt },
    );
  const saved = await page.request.put(`/api/reminders/${id}`, {
    headers: fixture.headers,
    data: {
      kind: 'time',
      startsAt: '2099-01-01T08:00',
      timeZone: null,
      recurrence: null,
      snoozedUntil: null,
    },
  });
  expect(saved.ok()).toBeTruthy();
  const second = await openSecondTab(page, 'Bake bread');
  for (const tab of [page, second])
    await expect
      .poll(() =>
        tab.evaluate(async (id) => {
          const { remindersCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          return remindersCollection.has(id);
        }, id),
      )
      .toBe(true);
  await cutOffServer(page);
  await edit(page, 'Older title', '2099-01-02T09:00');
  await waitForQueuedWrites(page);
  const server = await cutOffServer(second);
  await page.close();
  await lockFree(second, fixture.user.id);
  expect((await syncStatus(second)).sharedTab).toBe(true);
  await edit(second, null, null);
  await waitForQueuedWrites(second);
  await expect(card(second, 'Older title')).toBeVisible();

  await server.up({ online: true });
  await expect
    .poll(() => taskRow(second, fixture.headers, id), { timeout: APP_LOAD_TIMEOUT })
    .toMatchObject({ title: 'Older title', priority: '5' });
  await expect
    .poll(async () => {
      const [reminder] = await reminders();
      return [reminder?.starts_at, String(reminder?.snoozed_until).slice(0, 10)];
    })
    .toEqual(['2099-01-02T09:00', '2099-01-03']);
  await expect.poll(() => syncStatus(second)).toMatchObject({ pending: 0, sharedTab: false });
});

for (const theirs of [false, true])
  test(`an edit made after a refused one ${theirs ? 'does not undo another device’s' : 'is applied'}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The outbox does not depend on the layout.');
    test.slow();
    const fixture = await workspaceFixture(page);
    const id = fixture.ids['Bake bread']!;
    // It reloads below without a server.
    await waitForDeviceSync(page);
    await rowsStored(page);
    const server = await cutOffServer(page);
    // Once, and nothing else is answered.
    let refuses = false;
    await page.route('**/api/**', async (route) => {
      if (!refuses || route.request().method() !== 'PATCH') return route.fallback();
      refuses = false;
      return route.fulfill({ status: 400, headers: OWN_ANSWER, json: { error: 'Invalid change' } });
    });
    await rename(page, id, 'Refused');
    await page.evaluate(async (id) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { priority: 5 });
    }, id);
    await waitForQueuedWrites(page);
    refuses = true;
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(async () => (await syncStatus(page)).pending).toBe(1);
    // The one left in the outbox no longer holds the refused title.
    await expect(card(page, 'Bake bread')).toBeVisible();
    await page.reload();
    await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await rename(page, id, 'Mine');
    await waitForQueuedWrites(page);
    if (theirs) {
      const response = await page.request.patch(`/api/tasks/${id}`, {
        headers: fixture.headers,
        data: {
          changeId: randomUUID(),
          changes: { title: { before: 'Bake bread', after: 'Theirs' } },
        },
      });
      expect(response.ok()).toBeTruthy();
    }
    await server.up({ online: true });
    await expect
      .poll(() => taskRow(page, fixture.headers, id), { timeout: APP_LOAD_TIMEOUT })
      .toMatchObject({ title: theirs ? 'Theirs' : 'Mine', priority: '5' });
    await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
    await expect(card(page, theirs ? 'Theirs' : 'Mine')).toBeVisible();
  });

test('a change waiting behind one that has not streamed back says when the server is gone', async ({
  page,
}) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const server = await serverSwitch(page);
  await server.stall('tasks');
  await rename(page, id, 'First');
  await expect.poll(async () => (await taskRow(page, fixture.headers, id))?.title).toBe('First');
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
  // Not sent before the stream brings the first back.
  await rename(page, id, 'Second');
  await expect(page.getByRole('status').filter({ hasText: 'Saving…' })).toBeVisible();
  await server.down();
  await expect(page.getByRole('status').filter({ hasText: 'Offline · 1 unsaved' })).toBeVisible({
    timeout: 10_000,
  });

  // The app finds out by itself.
  await server.up({ online: false });
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Second');
  await expect.poll(() => syncStatus(page)).toMatchObject({ pending: 0, offline: false });
});

test('tabs opened at once all keep a copy on the device', async ({ page, context, isMobile }) => {
  test.skip(isMobile, 'The local database does not depend on the layout.');
  test.slow();
  await workspaceFixture(page);
  const url = page.url();
  // Left by tabs that closed. Every SQLite worker that starts removes them, and two that remove
  // the same one get in each other's way.
  await page.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    for (let i = 0; i < 100; i++) await root.getDirectoryHandle(`.ahp-left-${i}`, { create: true });
  });
  const tabs = await Promise.all([1, 2, 3].map(() => context.newPage()));
  await Promise.all(tabs.map((tab) => tab.goto(url)));
  for (const tab of tabs) {
    // Until the app shows, a network change can still load the tab again (`fixtures.ts`), which
    // fails code running in it. Not until its tasks show: in Firefox, tabs that share the
    // database start slowly.
    await expect(tab.getByRole('button', { name: /^Account: / })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    const stored = await tab.evaluate(async () => {
      const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      // Rows kept in memory only have nothing to scan.
      return typeof tasksCollection.config.persistence.adapter.scanRows === 'function';
    });
    expect(stored).toBe(true);
  }
});

// Each read of the tasks saves the tab's position, which moves its numbers on. Only in development
// do the tabs read every second, whether or not anything changed.
test('an offline reload shows an edit that two tabs were saving at the same time', {
  tag: '@development',
}, async ({ page, context, isMobile }) => {
  test.skip(isMobile, 'The device database works the same in every layout.');
  test.slow();
  const shape = /\/api\/shapes\/tasks\?/;
  // Tabs number their writes to the shared database, and a busy one learns of the other's too
  // late. Here neither hears of them at all.
  await context.addInitScript(() => {
    const post = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (message) {
      if (message?.payload?.type !== 'tx:committed') post.call(this, message);
    };
  });
  /** Holds a tab's reads of the tasks until it is released. */
  async function hold(tab: Page) {
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = false;
    await tab.route(shape, async (route) => {
      held = true;
      await released;
      await route.fallback();
    });
    await expect.poll(() => held, { timeout: APP_LOAD_TIMEOUT }).toBe(true);
    return release;
  }
  function countReads(tab: Page) {
    let reads = 0;
    tab.on('response', (response) => {
      if (shape.test(response.url())) reads++;
    });
    return () => reads;
  }

  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  await rowsStored(page);
  const second = await openSecondTab(page, 'Bake bread');

  // The first tab saves its position a few times, so its numbers run ahead.
  const releaseSecond = await hold(second);
  const firstReads = countReads(page);
  await expect.poll(firstReads, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(3);
  await hold(page);
  await rename(second, id, 'Saved by one');
  await expect
    .poll(async () => (await taskRow(second, fixture.headers, id))?.title)
    .toBe('Saved by one');

  // The second saves the edit under a number the first one took, then positions after it.
  const secondReads = countReads(second);
  releaseSecond();
  await expect.poll(secondReads, { timeout: APP_LOAD_TIMEOUT }).toBeGreaterThan(firstReads() + 5);
  await second.close();

  // Offline, or the page would take a new snapshot and put the device's rows right.
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await cutOffServer(page);
  await page.reload();
  await expect(card(page, 'Saved by one')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('signing out asks first about changes another tab has queued', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  // Opened before the change, so it has not counted it.
  const second = await openSecondTab(page, 'Bake bread');
  await second.goto('/settings/account');
  const signOut = second.getByRole('button', { name: 'Sign out', exact: true });
  await expect(signOut).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const server = await cutOffServer(page);
  await rename(page, id, 'Queued in the first tab');
  await waitForQueuedWrites(page);

  await signOut.click();
  const confirm = second.getByRole('dialog', { name: 'Sign out?' });
  await expect(confirm).toContainText('Signing out deletes 1 change');
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  // Nothing was deleted: the change still reaches the server.
  await server.up({ online: true });
  await expect
    .poll(async () => (await taskRow(second, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Queued in the first tab');
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
});

test('a tab stops saying that it saves once the tab with the outbox has sent the changes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const [bread, stock] = [fixture.ids['Bake bread']!, fixture.ids['Simmer stock']!];
  let holding = [bread, stock];
  await page.route(/\/api\/tasks\/[^/]+$/, (route) =>
    holding.some((id) => route.request().url().endsWith(id))
      ? route.abort('connectionrefused')
      : route.fallback(),
  );
  await rename(page, bread, 'Sent first');
  await rename(page, stock, 'Sent last');
  await waitForQueuedWrites(page);
  // Opened after the changes, so it finds both in the outbox.
  const second = await openSecondTab(page, 'Bake bread');
  const saving = second.getByRole('status').filter({ hasText: 'Saving…' });
  await expect(saving).toBeVisible();
  expect(await syncStatus(second)).toMatchObject({ pending: 2 });

  const pendingIds = (tab: Page) =>
    tab.evaluate(async () => {
      const { getPendingWriteIds } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
      return getPendingWriteIds() as string[];
    });
  const retry = () => page.evaluate(() => window.dispatchEvent(new Event('online')));
  // Queued after the second tab opened, and left waiting with the last.
  await rename(page, stock, 'Sent after that');
  await waitForQueuedWrites(page);
  holding = [stock];
  await retry();
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(2);
  await expect.poll(() => pendingIds(second)).toEqual(await pendingIds(page));
  await expect(saving).toBeVisible();

  holding = [];
  await retry();
  await expect.poll(async () => (await syncStatus(page)).pending).toBe(0);
  await expect(saving).toBeHidden();
  expect(await syncStatus(second)).toMatchObject({ pending: 0, sharedTab: true });
});

test('a sign-out cut short with its tab leaves the account able to save', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const second = await openSecondTab(page, 'Bake bread');
  // The server never hears of it. Held in the page, since a browser can still send a request that
  // a test holds once its tab closes, and before it loads, since the auth client keeps `fetch`.
  await second.addInitScript(() => {
    const send = window.fetch;
    window.fetch = (input, init) =>
      (input instanceof Request ? input.url : String(input)).endsWith('/api/auth/sign-out')
        ? new Promise(() => {})
        : send(input, init);
  });
  await second.goto('/settings/account');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  const marked = () =>
    page.evaluate(
      () => Object.keys(localStorage).filter((key) => key.includes('account-removed')).length,
    );
  await expect.poll(marked).toBe(1);
  await expect(rename(page, id, 'While signing out')).rejects.toThrow('signing out');
  await second.close();

  await expect.poll(marked).toBe(0);
  await rename(page, id, 'Saved after all');
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Saved after all');
});

test('signing out with the account open in two tabs takes it, and its data, off the device', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  // Has the account's database open, which keeps the tab below from deleting it.
  const second = await openSecondTab(page, 'Bake bread');
  await second.goto('/settings/account');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  for (const tab of [page, second]) await loginShown(tab);
  await expect.poll(() => leftOf(page, fixture.user.id), { timeout: APP_LOAD_TIMEOUT }).toEqual([]);
});

test('the tab that keeps the outbox still has it after it reloads, with another open', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const second = await openSecondTab(page, 'Bake bread');
  const server = await cutOffServer(page);
  await rename(page, fixture.ids['Bake bread']!, 'Before the reload');
  await waitForQueuedWrites(page);
  await page.reload();
  await expect(card(page, 'Before the reload')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // The queued change can show before the rest of what the device holds.
  await expect(card(page, 'Simmer stock')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  expect(await syncStatus(page)).toMatchObject({ sharedTab: false, pending: 1 });
  // Offline, only the tab with the outbox can keep a change.
  await rename(page, fixture.ids['Simmer stock']!, 'After the reload');
  await waitForQueuedWrites(page);
  expect(await syncStatus(page)).toMatchObject({ pending: 2 });
  await expect(card(page, 'After the reload')).toBeVisible();
  expect((await syncStatus(second)).sharedTab).toBe(true);

  await server.up({ online: true });
  for (const [task, title] of [
    ['Bake bread', 'Before the reload'],
    ['Simmer stock', 'After the reload'],
  ] as const) {
    await expect
      .poll(async () => (await taskRow(page, fixture.headers, fixture.ids[task]!))?.title, {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toBe(title);
  }
});

test('signing out and in again beside a tab with an open draft loads, and keeps its changes', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const second = await openSecondTab(page, 'Bake bread');
  // The first tab keeps the outbox open, and does not leave with the account while a draft is.
  await page.evaluate(async () => {
    const { holdUpdateReload } = await import(
      /* @vite-ignore */ '/src/lib/useUpdateReloadBlocked.ts'
    );
    holdUpdateReload();
  });
  await second.goto('/settings/account');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(second).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
  await second.getByLabel('Email').fill(fixture.email);
  await second.getByLabel('Password').fill('password123');
  await second.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(second.getByRole('button', { name: /^Account: / })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  // What the first tab queues from here on is not the signed-out session's, and stays.
  await cutOffServer(page);
  await rename(page, id, 'Queued after signing in again');
  await waitForQueuedWrites(page);
  await page.close();
  const token = await second.evaluate(() => localStorage.getItem('throw-auth-token'));
  const headers = { Authorization: `Bearer ${token}` };
  await expect
    .poll(async () => (await taskRow(second, headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Queued after signing in again');
});

test('a page with an open draft loads again after its account left and came back', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  const second = await openSecondTab(page, 'Bake bread');
  await page.evaluate(async () => {
    const { holdUpdateReload } = await import(
      /* @vite-ignore */ '/src/lib/useUpdateReloadBlocked.ts'
    );
    Object.assign(window, { closeDraft: holdUpdateReload() });
  });
  let loads = 0;
  page.on('load', () => {
    loads += 1;
  });
  await second.goto('/settings/account');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  await loginShown(second);
  await second.getByLabel('Email').fill(fixture.email);
  await second.getByLabel('Password').fill('password123');
  await second.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(second.getByRole('button', { name: /^Account: / })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.waitForTimeout(2000);
  expect(loads).toBe(0);

  await page.evaluate(() => (window as unknown as { closeDraft: () => void }).closeDraft());
  await expect.poll(() => loads, { timeout: APP_LOAD_TIMEOUT }).toBe(1);
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await rename(page, id, 'Made after it');
  const token = await second.evaluate(() => localStorage.getItem('throw-auth-token'));
  await expect
    .poll(async () => (await taskRow(second, { Authorization: `Bearer ${token}` }, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Made after it');
});

test('a tab closed before it could leave a signed-out account leaves no data behind', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const second = await openSecondTab(page, 'Bake bread');
  await page.evaluate(async (userId) => {
    const { holdUpdateReload } = await import(
      /* @vite-ignore */ '/src/lib/useUpdateReloadBlocked.ts'
    );
    holdUpdateReload();
    // SQLite lets go of its files between uses. This one cannot be deleted while the tab is open.
    const root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle(`throw-${userId}.held`, { create: true });
    Object.assign(window, { held: await file.createWritable() });
  }, fixture.user.id);
  await second.goto('/settings/account');
  await second.getByRole('button', { name: 'Sign out', exact: true }).click({
    timeout: APP_LOAD_TIMEOUT,
  });
  await loginShown(second);
  expect(await leftOf(second, fixture.user.id)).not.toEqual([]);
  await page.close();
  // The app deletes what was left once, as it starts.
  await filesFree(second, fixture.user.id);
  await second.reload();
  await loginShown(second);
  await expect
    .poll(() => leftOf(second, fixture.user.id), { timeout: APP_LOAD_TIMEOUT })
    .toEqual([]);
});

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

/**
 * Has the outbox try again now, as returning to the app does, rather than after its wait. While a try
 * is under way it has one more follow if that fails, however often this is called.
 */
const retry = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('online')));

const blockedNow = (page: Page) => page.getByRole('status').filter({ hasText: 'Blocked' });

/** Opens the question before a discard. */
async function askToDiscard(page: Page) {
  await page.getByRole('button', { name: 'Details' }).click();
  const details = page.getByRole('dialog', { name: 'Blocked change' });
  await details.getByRole('button', { name: 'Discard change…' }).click();
  return { details, discard: details.getByRole('button', { name: 'Discard', exact: true }) };
}

/** How many files wait on the device to be uploaded. */
const waitingFiles = (page: Page) =>
  page.evaluate(async () => {
    const { AttachmentStore } = await import(/* @vite-ignore */ '/src/lib/attachmentStore.ts');
    const { signedInUserId } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    const uploads = await new AttachmentStore(signedInUserId, () => false).uploads();
    return uploads.length as number;
  });

interface StoredChange {
  /** How many tries have failed. Stored once the outbox has set the time for the next one. */
  retryCount: number;
  metadata?: { discarded?: boolean };
}

/** The changes in the device's outbox. */
const storedChanges = (page: Page) =>
  page.evaluate(async () => {
    const { signedInUserId } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
    const outbox = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(`throw-outbox-${signedInUserId}`);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const values = await new Promise<string[]>((resolve, reject) => {
        const request = outbox.transaction('transactions').objectStore('transactions').getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      return values.map((value) => JSON.parse(value) as StoredChange);
    } finally {
      outbox.close();
    }
  });

/** How many changes in the device's outbox are marked as discarded, for the next page to drop. */
const storedDiscards = async (page: Page) =>
  (await storedChanges(page)).filter(({ metadata }) => metadata?.discarded === true).length;

/** How many tries of the only change in the outbox have failed, as far as the app is done with them. */
const failedTries = async (page: Page) => (await storedChanges(page))[0]?.retryCount ?? 0;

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
    // The answer has only left by now. Once the app is done with it, a retry is a try of its own.
    await expect.poll(() => failedTries(page)).toBeGreaterThanOrEqual(count);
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

for (const [end, sign] of [
  ['refused', 'online'],
  ['refused', 'visibilitychange'],
  ['lost', 'online'],
] as const)
  test(`a change goes at once if ${sign} comes while a try is being ${end}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(isMobile, 'The outbox does not depend on the layout.');
    test.slow();
    const fixture = await workspaceFixture(page);
    const id = fixture.ids['Bake bread']!;
    const refusal = { status: 403, contentType: 'text/html', body: '<h1>Forbidden</h1>' };
    const FAILURES = 5;
    let tries = 0;
    let endedAt = 0;
    let nextAt = 0;
    await page.route(`**/api/tasks/${id}`, async (route) => {
      tries += 1;
      if (tries < FAILURES) return route.fulfill(refusal);
      if (tries > FAILURES) {
        nextAt ||= Date.now();
        return route.continue();
      }
      // The request has left and has no answer yet.
      await page.evaluate((sign) => {
        const target = sign === 'online' ? window : document;
        target.dispatchEvent(new Event(sign));
      }, sign);
      endedAt = Date.now();
      return end === 'refused' ? route.fulfill(refusal) : route.abort('connectionreset');
    });
    await rename(page, id, 'Bake rye');
    for (let count = 1; count < FAILURES; count += 1) {
      await expect.poll(() => failedTries(page)).toBeGreaterThanOrEqual(count);
      await retry(page);
    }
    // By itself the outbox would wait another 16 seconds or more.
    await expect.poll(() => nextAt, { timeout: 12_000 }).toBeGreaterThan(0);
    expect(nextAt - endedAt).toBeLessThan(5000);
    await expect
      .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
        timeout: APP_LOAD_TIMEOUT,
      })
      .toBe('Bake rye');
    await expect.poll(() => pending(page)).toBe(0);
    expect(tries).toBe(FAILURES + 1);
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

test('nothing is blocked while the server is not there, whatever answers in its place', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const id = fixture.ids['Bake bread']!;
  /** Every state the page goes through. */
  await page.evaluate(async () => {
    const { getSyncStatus, subscribeToSyncStatus } = await import(
      /* @vite-ignore */ '/src/lib/syncStatus.ts'
    );
    const seen: string[] = [];
    Object.assign(window, { blockedSeen: seen });
    subscribeToSyncStatus(() => {
      const { blocked } = getSyncStatus();
      if (blocked) seen.push(blocked.label);
    });
  });
  // As the sign-in page of a hotel's network does, from the moment the change is on its way: the app
  // knows of nothing yet, since the server had just answered its check.
  let isAway = true;
  let refused = 0;
  const welcome = { status: 403, contentType: 'text/html', body: '<h1>Welcome</h1>' };
  await page.route('**/api/compatibility', (route) =>
    isAway && refused > 0 ? route.fulfill(welcome) : route.fallback(),
  );
  await page.route(`**/api/tasks/${id}`, (route) => {
    if (!isAway) return route.fallback();
    refused += 1;
    return route.fulfill(welcome);
  });
  await rename(page, id, 'Bake rye');
  await expect.poll(() => refused).toBe(1);
  await expect(page.getByRole('status').filter({ hasText: 'Offline · 1 unsaved' })).toBeVisible();
  await retry(page);
  await expect(page.getByRole('status').filter({ hasText: 'Offline · 1 unsaved' })).toBeVisible();
  isAway = false;
  await retry(page);
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, id))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Bake rye');
  await expect.poll(() => pending(page)).toBe(0);
  expect(
    await page.evaluate(() => (window as unknown as { blockedSeen: string[] }).blockedSeen),
  ).toEqual([]);
});

test('a discarded change takes along what needs it, and says so first', async ({ page }) => {
  test.slow();
  const fixture = await workspaceFixture(page);
  const stock = fixture.ids['Simmer stock']!;
  // Only the new task is refused. What is sent of the others gets to the server.
  await page.route('**/api/tasks', (route) =>
    route.request().postDataJSON().title === 'Bake <script>'
      ? route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Blocked</h1>' })
      : route.fallback(),
  );
  const id = await page.evaluate(
    async ({ projectId, stock }) => {
      const { createTask, updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      const { addComment } = await import(/* @vite-ignore */ '/src/lib/comments.ts');
      const { addAttachment } = await import(/* @vite-ignore */ '/src/lib/attachments.ts');
      const id: string = createTask(projectId, { title: 'Bake <script>' });
      createTask(projectId, { title: 'Knead', parentId: id });
      addComment(id, [{ type: 'text', text: 'Rye, please' }]);
      updateTask(stock, { title: 'Simmer broth' });
      await addAttachment(id, new File(['flour'], 'list.txt', { type: 'text/plain' }));
      return id;
    },
    { projectId: fixture.projectIds.Kitchen!, stock },
  );
  /** What is sent for the task that will not be there. */
  const sent: string[] = [];
  page.on('request', (request) => {
    // The change itself can be tried once more until it is discarded.
    if (request.method() === 'GET' || request.postData()?.includes('Bake <script>')) return;
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/tasks') || request.postData()?.includes(id)) sent.push(pathname);
  });
  await expect(blockedNow(page)).toContainText('Blocked · 4 unsaved');
  const { details, discard } = await askToDiscard(page);
  await expect(details).toContainText('and 2 changes and 1 file that need it');
  await expect(details).toContainText('The other changes are then sent.');
  await discard.click();

  await expect(blockedNow(page)).toBeHidden();
  await expect(card(page, 'Simmer broth')).toBeVisible();
  await expect(card(page, 'Bake <script>')).toBeHidden();
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, stock))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Simmer broth');
  await expect.poll(() => pending(page)).toBe(0);
  await expect(unsaved(page)).toBeHidden();
  await expect(page.getByText('was not attached')).toBeHidden();
  expect(sent).toEqual([]);
  await expect.poll(() => waitingFiles(page)).toBe(0);
});

test('a discard holds when the page reloads while the change is still being sent', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'The outbox does not depend on the layout.');
  test.slow();
  const fixture = await workspaceFixture(page);
  const stock = fixture.ids['Simmer stock']!;
  let isHeld = false;
  let tries = 0;
  await page.route('**/api/tasks', async (route) => {
    tries += 1;
    // Its answer never comes, or once the page is gone.
    if (isHeld) return;
    await route.fulfill({ status: 403, contentType: 'text/html', body: '<h1>Blocked</h1>' });
  });
  await page.evaluate(async (projectId) => {
    const { createTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    const { addAttachment } = await import(/* @vite-ignore */ '/src/lib/attachments.ts');
    const id: string = createTask(projectId, { title: 'Bake <script>' });
    await addAttachment(id, new File(['flour'], 'list.txt', { type: 'text/plain' }));
  }, fixture.projectIds.Kitchen!);
  await rename(page, stock, 'Simmer broth');
  await expect(blockedNow(page)).toBeVisible();
  const { discard } = await askToDiscard(page);
  await expect(discard).toBeEnabled();
  isHeld = true;
  const before = tries;
  await retry(page);
  await expect.poll(() => tries).toBe(before + 1);
  await discard.click();
  await expect(discard).toBeDisabled();
  // The button is disabled before the discard is on the device, and a reload in between undoes it.
  await expect.poll(() => storedDiscards(page)).toBe(1);
  await page.reload();
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, stock))?.title, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Simmer broth');
  await expect.poll(() => pending(page)).toBe(0);
  // A page that opened without the file's task would send it to none.
  await expect.poll(() => waitingFiles(page)).toBe(0);
  expect(tries).toBe(before + 1);
  await expect(card(page, 'Bake <script>')).toBeHidden();
});

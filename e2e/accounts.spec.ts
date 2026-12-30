import { finger, settled } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  createAccount,
  shapeRows,
  signUp,
  waitForDeviceSync,
  waitForQueuedWrites,
} from './helpers';
import { cutOffServer } from './server-connection';

type Account = Awaited<ReturnType<typeof createAccount>>;

/**
 * Gives the page's account a workspace name of its own, to tell whose data is showing, and
 * waits for the server to have it, so another tab loading the account sees it too.
 */
async function nameWorkspace(page: Page, name: string) {
  await renameOnDevice(page, name);
  await expect
    .poll(
      () =>
        page.evaluate(
          async () =>
            (await import(/* @vite-ignore */ '/src/lib/syncStatus.ts')).getSyncStatus().pending,
        ),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(0);
}

/** Renames the page's workspace, which shows at once. */
async function renameOnDevice(page: Page, name: string) {
  // A reload's snapshot can briefly empty the collection behind what the page shows.
  await expect
    .poll(
      () =>
        page.evaluate(async (name) => {
          const { workspacesCollection } = await import(
            /* @vite-ignore */ '/src/lib/collections.ts'
          );
          const { renameWorkspace } = await import(/* @vite-ignore */ '/src/lib/workspaces.ts');
          const [workspace] = [...workspacesCollection.values()] as { id: string }[];
          if (!workspace) return false;
          renameWorkspace(workspace.id, name);
          return true;
        }, name),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
}

const phone = (page: Page) => (page.viewportSize()?.width ?? 0) < 768;

/**
 * The list of the device's accounts (ADR 0016): beside the desktop rail's avatar, or in the
 * phone's project switcher.
 */
async function openAccounts(page: Page) {
  if (phone(page)) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Projects' })
      .getByRole('button', { name: /^Account: / })
      .click();
  } else {
    await page.getByRole('button', { name: /^Account: / }).click();
  }
  // The popover or the drawer's page, not Settings' own list of them.
  const list = page.getByRole('dialog').getByRole('list', { name: 'Accounts' });
  await expect(list).toBeVisible();
  return list;
}

/** Signs another account in from the list's "Add account", beside the one in use. */
async function addAccount(page: Page) {
  const account = await createAccount(page.request);
  await openAccounts(page);
  await page.getByRole('link', { name: 'Add account' }).click();
  await expect(page.getByRole('button', { name: 'Back to your tasks' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  return account;
}

async function switchAccount(page: Page, account: Account) {
  const list = await openAccounts(page);
  await list.getByRole('button', { name: account.email, exact: true }).click();
}

async function signOutAccount(page: Page, account: Account) {
  const list = await openAccounts(page);
  await list.getByRole('button', { name: `Sign out ${account.email}`, exact: true }).click();
  const confirm = page.getByRole('dialog', { name: `Sign out ${account.email}?` });
  await confirm.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(confirm).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
}

/**
 * A swipe across the account's avatar: sideways with a mouse on desktop, and on a phone upwards
 * with a real finger, inside the drawer that has a pull of its own.
 */
async function swipeAvatar(page: Page) {
  if (!phone(page)) {
    const avatar = await settled(
      page.getByRole('button', { name: /^Account: / }).locator('[data-account-avatar]'),
    );
    const box = await avatar.boundingBox();
    if (!box) throw new Error('No avatar to swipe');
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 12, y, { steps: 3 });
    await page.mouse.move(x - 28, y, { steps: 3 });
    await page.mouse.up();
    return;
  }
  await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
  const avatar = await settled(
    page
      .getByRole('dialog', { name: 'Projects' })
      .getByRole('button', { name: /^Account: / })
      .locator('[data-account-avatar]'),
  );
  const box = await avatar.boundingBox();
  if (!box) throw new Error('No avatar to swipe');
  const touch = await finger(page);
  await touch.press(avatar, 30);
  await touch.move({ x: box.x + box.width / 2, y: box.y + box.height / 2 - 30 }, 160);
  await touch.lift();
}

/** What the device keeps for an account: its SQLite files and its outbox. */
function storedFor(page: Page, account: Account) {
  return page.evaluate(async (userId) => {
    const root = await navigator.storage.getDirectory();
    let database = false;
    for await (const name of root.keys()) if (name.startsWith(`throw-${userId}`)) database = true;
    const outbox = (await indexedDB.databases()).some(
      ({ name }) => name === `throw-outbox-${userId}`,
    );
    return { database, outbox };
  }, account.user.id);
}

const summary = (page: Page) => page.getByRole('region', { name: 'Signed in as' });

test('accounts signed in together keep their own data, at their own addresses', async ({
  page,
}) => {
  const first = await signUp(page);
  await nameWorkspace(page, 'First space');
  // One account has nobody to be told apart from.
  await expect(page).toHaveURL(/^[^?#]*\/\/[^/]+\/w\//);

  const second = await addAccount(page);
  // With several signed in, the address says whose page it is, through the router's
  // redirects too.
  await expect(page).toHaveURL(/\/u\/2\/w\//);
  await expect(page.getByRole('heading', { name: 'First space' })).toBeHidden();
  await nameWorkspace(page, 'Second space');

  // A swipe across the avatar goes to the other account.
  await swipeAvatar(page);
  await expect(page.getByText(`Switched to ${first.email}`)).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page).toHaveURL(/\/u\/1\/w\//);
  await expect(page.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('heading', { name: 'Second space' })).toBeHidden();
  // The list marks the account in use, and a tap on another switches to it.
  const list = await openAccounts(page);
  await expect(list.getByRole('button', { name: first.email, exact: true })).toHaveAttribute(
    'aria-current',
    'true',
  );
  await list.getByRole('button', { name: second.email, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Second space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page).toHaveURL(/\/u\/2\/w\//);
  await switchAccount(page, first);
  await expect(page.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  // The browser's cookie is the second account's; the bearer token says whose write it is.
  await nameWorkspace(page, 'First renamed');
  await expect
    .poll(async () => (await shapeRows(page.request, 'workspaces', first.headers))[0]?.name)
    .toBe('First renamed');
  expect((await shapeRows(page.request, 'workspaces', second.headers))[0]?.name).toBe(
    'Second space',
  );
});

test('tabs show different accounts side by side, and signing one out leaves the rest', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Tabs and signing out do not depend on the layout.');
  // This scenario signs in three times and loads both tabs repeatedly.
  test.slow();
  const first = await signUp(page);
  await nameWorkspace(page, 'First space');
  const second = await addAccount(page);
  await nameWorkspace(page, 'Second space');

  // A new tab starts as the account last used.
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(tab).toHaveURL(/\/u\/2\/w\//, { timeout: APP_LOAD_TIMEOUT });
  await expect(tab.getByRole('heading', { name: 'Second space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  await switchAccount(page, first);
  await expect(page.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  // The other tab keeps the second account through a reload, and each writes as its own.
  await tab.reload();
  await expect(tab).toHaveURL(/\/u\/2\/w\//);
  await expect(tab.getByRole('heading', { name: 'Second space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await nameWorkspace(tab, 'Second renamed');
  await nameWorkspace(page, 'First renamed');
  await expect(tab.getByRole('heading', { name: 'Second renamed' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'First renamed' })).toBeVisible();

  expect(await storedFor(page, second)).toEqual({ database: true, outbox: true });
  // Hold the server response to verify the other tab refuses writes during sign-out.
  let finishSignOut = () => {};
  const waitForRelease = new Promise<void>((resolve) => {
    finishSignOut = resolve;
  });
  await page.route(
    '**/api/auth/sign-out',
    async (route) => {
      await waitForRelease;
      await route.continue();
    },
    { times: 1 },
  );
  const request = page.waitForRequest('**/api/auth/sign-out');
  const leaving = signOutAccount(page, second);
  try {
    await request;
    // Firefox can deliver the storage change after the initiating tab starts its fetch.
    await tab.waitForFunction(
      (id) => localStorage.getItem(`throw-account-removed:${id}`) === 'true',
      second.user.id,
    );
    const blocked = await tab.evaluate(async () => {
      const { write } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      try {
        write(() => {});
        return 'write accepted';
      } catch (error) {
        return String(error);
      }
    });
    expect(blocked).toContain('signing out');
  } finally {
    finishSignOut();
    await leaving;
  }
  // This page stays as it is.
  await expect(page.getByRole('heading', { name: 'First renamed' })).toBeVisible();
  // The tab that showed the signed-out account moves to the one left, which needs no number,
  // and deletes the database it held open.
  await expect(tab.getByRole('heading', { name: 'First renamed' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(tab).toHaveURL(/^[^?#]*\/\/[^/]+\/w\//);
  await expect.poll(() => storedFor(page, second)).toEqual({ database: false, outbox: false });
  expect(await storedFor(page, first)).toEqual({ database: true, outbox: true });
  await tab.close();

  // Signing out the account in use goes on as another, and to sign-in only when none is left.
  await addAccount(page);
  await page.goto('/settings/account');
  await expect(page).toHaveURL(/\/u\/3\/settings\/account$/);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'First renamed' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.goto('/settings/account');
  await expect(summary(page)).toContainText(first.email);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByRole('button', { name: 'Back to your tasks' })).toBeHidden();
});

/** Renames the page's workspace on the device, for a server that does not hear of it. */
async function renameUnsent(page: Page, name: string) {
  await renameOnDevice(page, name);
  await waitForQueuedWrites(page);
}

/** The names of a workspace that reach the server from here on. */
function namesSent(page: Page) {
  const names: string[] = [];
  page.context().on('response', (response) => {
    const request = response.request();
    if (request.method() === 'PATCH' && request.url().includes('/api/workspaces/'))
      names.push(request.postDataJSON().name);
  });
  return names;
}

/** Confirms a sign-out in `tab` after `page` has saved one more change than it says. */
async function confirmTooLate(tab: Page, page: Page, name: string) {
  const question = tab.getByRole('dialog', { name });
  await expect(question).toContainText(
    'Signing out deletes 1 change that has not reached the server.',
  );
  await renameUnsent(page, 'Second change');
  const confirm = question.getByRole('button', { name: 'Sign out', exact: true });
  await confirm.click();
  await expect(question).toContainText(
    'There are new changes. Signing out deletes 2 changes that have not reached the server.',
  );
  await expect(question.getByRole('button', { name: 'Cancel' })).toBeFocused();
  return { question, confirm };
}

for (const from of ['the settings', 'the list of accounts', 'another account'])
  test(`signing out from ${from} asks again about a change saved meanwhile`, async ({ page }) => {
    test.slow();
    const other = from === 'another account' ? await signUp(page) : null;
    const account = other ? await addAccount(page) : await signUp(page);
    await waitForDeviceSync(page);
    const tab = await page.context().newPage();
    await tab.goto(from === 'the settings' ? '/settings/account' : other ? '/u/1/' : '/');
    await expect(
      from === 'the settings'
        ? summary(tab)
        : tab.getByRole('heading', { name: 'Personal', exact: true }),
    ).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    const names = namesSent(page);
    await cutOffServer(page.context(), '**/api/workspaces/**');
    await renameUnsent(page, 'First change');

    if (from === 'the settings')
      await tab.getByRole('button', { name: 'Sign out', exact: true }).click();
    else
      await (await openAccounts(tab))
        .getByRole('button', { name: `Sign out ${account.email}`, exact: true })
        .click();
    const { question, confirm } = await confirmTooLate(
      tab,
      page,
      from === 'the settings' ? 'Sign out?' : `Sign out ${account.email}?`,
    );
    expect(await storedFor(tab, account)).toEqual({ database: true, outbox: true });
    await confirm.click();
    await expect(question).toBeHidden({ timeout: APP_LOAD_TIMEOUT });
    for (const each of [page, tab])
      if (other)
        await expect(each.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
          timeout: APP_LOAD_TIMEOUT,
        });
      else await expect(each).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
    await expect
      .poll(() => storedFor(tab, account), { timeout: APP_LOAD_TIMEOUT })
      .toEqual({ database: false, outbox: false });
    expect(names).toEqual([]);
  });

test('a sign-out that asks again and is cancelled deletes nothing, and all is sent', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What is sent does not depend on the layout.');
  test.slow();
  const account = await signUp(page);
  await waitForDeviceSync(page);
  const tab = await page.context().newPage();
  await tab.goto('/settings/account');
  await expect(summary(tab)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  const names = namesSent(page);
  const server = await cutOffServer(page.context(), '**/api/workspaces/**');
  await renameUnsent(page, 'First change');
  await tab.getByRole('button', { name: 'Sign out', exact: true }).click();
  const { question } = await confirmTooLate(tab, page, 'Sign out?');
  // Another tab can save while it asks.
  await renameUnsent(page, 'Third change');
  await question.getByRole('button', { name: 'Cancel' }).click();
  await expect(question).toBeHidden();
  expect(names).toEqual([]);
  await server.up({ online: true });
  await expect.poll(() => names).toEqual(['First change', 'Second change', 'Third change']);
  await expect
    .poll(async () => (await shapeRows(page.request, 'workspaces', account.headers))[0]?.name)
    .toBe('Third change');
  await expect(page.getByRole('heading', { name: 'Third change' })).toBeVisible();
});

test('a page kept open after its account signed out does not act as another', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Whose request it is does not depend on the layout.');
  test.slow();
  const first = await signUp(page);
  const tab = await page.context().newPage();
  await tab.goto('/');
  await expect(tab.getByRole('heading', { name: 'Personal' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  // The browser's cookie is now the second account's.
  await addAccount(page);
  // An open draft keeps the first account's page from leaving.
  await tab.evaluate(async () => {
    const { holdUpdateReload } = await import(
      /* @vite-ignore */ '/src/lib/useUpdateReloadBlocked.ts'
    );
    holdUpdateReload();
  });
  await signOutAccount(page, first);
  const asked = () =>
    tab.evaluate(async () => {
      const { api } = await import(/* @vite-ignore */ '/src/lib/api.ts');
      const { authClient, getAuthToken } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
      const status = await api.mcpTokens().then(
        () => 200,
        (error: { status?: number }) => error.status,
      );
      return { token: getAuthToken(), status, session: (await authClient.getSession()).data };
    });
  await expect.poll(asked).toEqual({ token: null, status: 401, session: null });
});

test('signing out does not wait for a server that never answers', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  const account = await signUp(page);
  await page.goto('/settings/account');
  let asked = 0;
  await page.route('**/api/auth/sign-out', () => {
    asked += 1;
  });
  await page
    .getByRole('button', { name: 'Sign out', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  expect(asked).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem('throw-auth-token'))).toBeNull();
  await expect.poll(() => storedFor(page, account)).toEqual({ database: false, outbox: false });
});

test('what a closing tab still had open is deleted without another start', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What is left on the device does not depend on the layout.');
  const gone = { user: { id: 'gone' } } as Account;
  // A worker has the database's file open, as a tab's does, until the app has failed to delete it.
  const tab = await page.context().newPage();
  await tab.goto('/login');
  await tab.evaluate(async () => {
    const code = `(async () => {
      const root = await navigator.storage.getDirectory();
      const file = await root.getFileHandle('throw-gone.sqlite', { create: true });
      const handle = await file.createSyncAccessHandle();
      new BroadcastChannel('in-use').onmessage = () => handle.close();
      postMessage('open');
    })()`;
    const worker = new Worker(URL.createObjectURL(new Blob([code])));
    await new Promise((resolve) => {
      worker.onmessage = resolve;
    });
    Object.assign(window, { worker });
    localStorage.setItem('throw-account-removed:gone', 'true');
  });
  expect((await storedFor(tab, gone)).database).toBe(true);

  await page.addInitScript(() => {
    const remove = FileSystemDirectoryHandle.prototype.removeEntry;
    FileSystemDirectoryHandle.prototype.removeEntry = async function (...args) {
      try {
        await remove.apply(this, args);
      } catch (error) {
        Object.assign(window, { refused: (error as Error).name });
        new BroadcastChannel('in-use').postMessage('refused');
        throw error;
      }
    };
  });
  await page.goto('/login');
  await expect.poll(async () => (await storedFor(page, gone)).database).toBe(false);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('throw-account-removed:gone')))
    .toBeNull();
  // The first try did fail.
  expect(await page.evaluate(() => (window as unknown as { refused?: string }).refused)).toBe(
    'NoModificationAllowedError',
  );
});

/**
 * Opens a tab that stays in the middle of signing an account out until `goOn`: either waiting for the
 * server, or in a step that deletes its data. The step itself is done by then, as what the tab does
 * next is what matters.
 */
async function openStuckTab(page: Page, path: string, at: 'server' | 'deletion') {
  const tab = await page.context().newPage();
  await tab.addInitScript((at) => {
    const freed = new Promise((resolve) => window.addEventListener('test-go-on', resolve));
    const stop = () => {
      Object.assign(window, { isStuck: true });
      return freed;
    };
    if (at === 'deletion') {
      const remove = FileSystemDirectoryHandle.prototype.removeEntry;
      FileSystemDirectoryHandle.prototype.removeEntry = async function (...args) {
        await remove.apply(this, args);
        await stop();
      };
      return;
    }
    // The app gives up on the server after five seconds.
    const start = window.setTimeout;
    window.setTimeout = ((run: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms !== 5000) return start(run, ms, ...rest);
      void freed.then(run);
      return 0;
    }) as typeof window.setTimeout;
    const send = window.fetch;
    window.fetch = async (input, init) => {
      const answer = await send(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/api/auth/sign-out')) await stop();
      return answer;
    };
  }, at);
  await tab.goto(path);
  return tab;
}

const untilStuck = (tab: Page) =>
  expect
    .poll(() => tab.evaluate(() => 'isStuck' in window), { timeout: APP_LOAD_TIMEOUT })
    .toBe(true);

async function signInAgain(page: Page, account: Account) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(account.email, { timeout: APP_LOAD_TIMEOUT });
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** `tab` goes on, and what was changed on `page` since it signed in again is kept, and is sent. */
async function expectKept(page: Page, tab: Page) {
  const server = await cutOffServer(page.context(), '**/api/workspaces/**');
  await renameUnsent(page, 'Changed since');
  const token = () => page.evaluate(() => localStorage.getItem('throw-auth-token'));
  const session = await token();
  const headers = { Authorization: `Bearer ${session}` };
  await tab.evaluate(() => window.dispatchEvent(new Event('test-go-on')));
  // Longer than the rest of a sign-out takes.
  await page.waitForTimeout(4000);
  expect(await token()).toBe(session);
  // It can show the account again by now, and would take the outbox while this page reloads. Only the
  // tab that has the outbox shows what is not sent yet.
  await tab.close();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Changed since', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await server.up({ online: true });
  await expect
    .poll(async () => (await shapeRows(page.request, 'workspaces', headers))[0]?.name, {
      timeout: APP_LOAD_TIMEOUT,
    })
    .toBe('Changed since');
}

test('signing in again during a sign-out keeps what is changed from then on', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'What is kept does not depend on the layout.');
  test.slow();
  const account = await signUp(page);
  const tab = await openStuckTab(page, '/settings/account', 'server');
  await tab
    .getByRole('button', { name: 'Sign out', exact: true })
    .click({ timeout: APP_LOAD_TIMEOUT });
  await untilStuck(tab);
  await signInAgain(page, account);
  await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expectKept(page, tab);
});

for (const which of ['the account in use', 'another account'])
  test(`signing in again does not wait for good for a tab stuck signing out ${which}`, async ({
    page,
    isMobile,
  }) => {
    const isOther = which === 'another account';
    test.skip(isMobile && isOther, 'The one with the account in use runs on both layouts.');
    test.slow();
    const account = await signUp(page);
    await waitForDeviceSync(page);
    const tab = await openStuckTab(page, isOther ? '/' : '/settings/account', 'deletion');
    if (isOther) {
      await expect(tab.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
        timeout: APP_LOAD_TIMEOUT,
      });
      await addAccount(tab);
    }
    // Its database can be deleted only once no other tab has it open.
    await page.goto('about:blank');
    if (isOther)
      await (await openAccounts(tab))
        .getByRole('button', { name: `Sign out ${account.email}`, exact: true })
        .click()
        .then(() =>
          tab
            .getByRole('dialog', { name: `Sign out ${account.email}?` })
            .getByRole('button', { name: 'Sign out', exact: true })
            .click(),
        );
    else
      await tab
        .getByRole('button', { name: 'Sign out', exact: true })
        .click({ timeout: APP_LOAD_TIMEOUT });
    await untilStuck(tab);
    await signInAgain(page, account);
    await expect(page.getByRole('button', { name: 'Finishing sign-out…' })).toBeDisabled();
    // It waits for 20 seconds.
    await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT + 25_000,
    });
    await expectKept(page, tab);
  });

test('an account signed in past a stuck tab can be signed out again', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Signing out does not depend on the layout.');
  test.slow();
  const account = await signUp(page);
  await waitForDeviceSync(page);
  const tab = await openStuckTab(page, '/settings/account', 'deletion');
  const signOut = (each: Page) =>
    each
      .getByRole('button', { name: 'Sign out', exact: true })
      .click({ timeout: APP_LOAD_TIMEOUT });
  await page.goto('about:blank');
  await signOut(tab);
  await untilStuck(tab);
  await signInAgain(page, account);
  // Each waits for the stuck tab for 20 seconds.
  await expect(page.getByRole('heading', { name: 'Personal', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT + 25_000,
  });
  await page.goto('/settings/account');
  await signOut(page);
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT + 25_000 });
  expect(await page.evaluate(() => localStorage.getItem('throw-auth-token'))).toBeNull();
});

test('an address names its account, as a bookmark of it does', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Addresses do not depend on the layout.');
  const first = await signUp(page);
  await nameWorkspace(page, 'First space');
  const second = await addAccount(page);
  await nameWorkspace(page, 'Second space');

  // The tab shows the second account; the address asks for the first.
  await page.goto('/u/1/');
  await expect(page.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page).toHaveURL(/\/u\/1\/w\//);
  // Links within the app keep the account's number.
  await page.goto('/u/1/settings/account');
  await expect(summary(page)).toContainText(first.email, { timeout: APP_LOAD_TIMEOUT });
  await page.reload();
  await expect(summary(page)).toContainText(first.email, { timeout: APP_LOAD_TIMEOUT });

  // Another tab opens the other account's address beside it.
  const tab = await page.context().newPage();
  await tab.goto('/u/2/settings/account');
  await expect(summary(tab)).toContainText(second.email, { timeout: APP_LOAD_TIMEOUT });
  await tab.close();

  // An address of an account that signed out asks for it, then carries on to its page.
  await signOutAccount(page, second);
  await page.goto('/u/2/settings/account');
  await expect(page).toHaveURL(/\/login\?redirect=%2Fsettings%2Faccount$/, {
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.getByLabel('Email').fill(second.email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  // It signs in again with the number its bookmarks name.
  await expect(page).toHaveURL(/\/u\/2\/settings\/account$/, { timeout: APP_LOAD_TIMEOUT });
  await expect(summary(page)).toContainText(second.email, { timeout: APP_LOAD_TIMEOUT });
  // A number nobody has on this device asks to sign in, too.
  await page.goto('/u/9/');
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByRole('button', { name: 'Back to your tasks' })).toBeVisible();
});

test('putting the accounts in order renumbers their addresses, in every open tab', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'Addresses do not depend on the layout.');
  await signUp(page);
  await nameWorkspace(page, 'First space');
  const second = await addAccount(page);
  await nameWorkspace(page, 'Second space');
  await expect(page).toHaveURL(/\/u\/2\/w\//);
  const tab = await page.context().newPage();
  await tab.goto('/u/1/');
  await expect(tab.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  const list = await openAccounts(page);
  await page.getByRole('button', { name: `Move ${second.email}` }).press('ArrowUp');
  await expect(list.getByRole('listitem').first()).toContainText(second.email);

  // Both tabs keep their accounts and take their new numbers, without loading again.
  await expect(page).toHaveURL(/\/u\/1\/w\//);
  await expect(tab).toHaveURL(/\/u\/2\/w\//);
  await expect(tab.getByRole('heading', { name: 'First space' })).toBeVisible();
  await expect(tab.getByRole('link', { name: 'Settings' })).toHaveAttribute(
    'href',
    '/u/2/settings',
  );
  await page.keyboard.press('Escape');
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveAttribute(
    'href',
    '/u/1/settings',
  );
  // The new numbers hold across loads.
  await page.goto('/u/1/');
  await expect(page.getByRole('heading', { name: 'Second space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await tab.reload();
  await expect(tab).toHaveURL(/\/u\/2\/w\//, { timeout: APP_LOAD_TIMEOUT });
  await expect(tab.getByRole('heading', { name: 'First space' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await tab.close();
});

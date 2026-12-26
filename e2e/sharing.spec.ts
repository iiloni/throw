import { randomUUID } from 'node:crypto';
import { connection } from './attachment-helpers';
import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  createAccount,
  shapeRows,
  signUp,
  waitForDeviceSync,
  waitForShapeRow,
} from './helpers';

const LINK = 'https://example.com/a/page?from=share#part';
const NOTHING_OPENS_MS = 2500;

const capture = (page: Page) => page.getByRole('dialog', { name: 'New task', exact: true });
const title = (page: Page) => capture(page).getByRole('textbox', { name: 'Task title' });
const description = (page: Page) => capture(page).getByRole('textbox', { name: 'Description' });
const project = (page: Page) =>
  capture(page).getByRole('button', { name: 'Choose capture project' });
const taskTitle = (page: Page) =>
  page.getByLabel('Task', { exact: true }).getByRole('textbox', { name: 'Task title' });

type Account = Awaited<ReturnType<typeof createAccount>>;

async function addProject(page: Page, account: Account, name: string, key: string) {
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const id = randomUUID();
  const response = await page.request.post('/api/projects', {
    headers: account.headers,
    data: {
      id,
      workspaceId: String(workspace?.id),
      name,
      key,
      color: 'teal',
      icon: null,
      position: key,
      statuses: (['backlog', 'active', 'done', 'cancelled'] as const).map((category) => ({
        id: randomUUID(),
        category,
        name: category,
        position: 'a0',
        isDefault: true,
      })),
    },
  });
  expect(response.status()).toBe(201);
  return id;
}

const tasks = async (page: Page, account: Account) =>
  (await shapeRows(page.request, 'tasks', account.headers)).map((row) => String(row.title));

type SentFile = { name: string; type: string; size: number };

/** Keeps a share as the service worker does, which the development server has none of. */
function stage(
  page: Page,
  { files = [], ...sent }: { title?: string; text?: string; url?: string; files?: SentFile[] },
) {
  return page.evaluate(
    async ({ sent, files }) => {
      const { captureWebShare } = await import(/* @vite-ignore */ '/src/lib/shareInbox.ts');
      const form = new FormData();
      for (const [name, value] of Object.entries(sent)) form.set(name, value);
      for (const { name, type, size } of files)
        form.append('files', new File(['x'.repeat(size)], name, { type }));
      const share = await captureWebShare(form);
      if (!('id' in share)) throw new Error(share.error);
      await share.stored;
      return share.id as string;
    },
    { sent, files },
  );
}

const text = (name: string, size = 20): SentFile => ({ name, type: 'text/plain', size });
const fileList = (page: Page) => capture(page).getByRole('list', { name: 'Files to attach' });
const taskFiles = (page: Page) => page.getByRole('region', { name: 'Files', exact: true });
const onServer = async (page: Page, account: Account) =>
  (await shapeRows(page.request, 'attachments', account.headers))
    .map(({ name, status, task_id }) => `${name} ${status} ${task_id}`)
    .sort();

/** How many records the inbox has: the shares, their receipts and the bytes of files. */
const inboxSize = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const request = indexedDB.open('throw-incoming-shares');
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const count = request.result.transaction('shares').objectStore('shares').count();
          count.onsuccess = () => resolve(count.result);
          request.result.close();
        };
      }),
  );

/** Opens the page that the service worker would, with a share it has kept. */
async function share(page: Page, sent: Parameters<typeof stage>[1]) {
  const id = await stage(page, sent);
  await page.goto(`/share?id=${id}`);
  return id;
}

/** Whether the device has noted that a share was saved or canceled, which takes it a moment. */
const isDealtWith = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const { getIncomingShare } = await import(/* @vite-ignore */ '/src/lib/shareInbox.ts');
    return (await getIncomingShare(id))?.complete ?? false;
  }, id);

async function expectNothingWaits(page: Page) {
  await waitForDeviceSync(page);
  await page.waitForTimeout(NOTHING_OPENS_MS);
  await expect(capture(page)).toHaveCount(0);
}

async function signIn(page: Page, account: Account) {
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('a shared page fills in the capture window, and becomes one task once it is saved', async ({
  page,
}) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await addProject(page, account, 'Throw', 'THR');
  const id = await share(page, { title: '<i>Example</i> page', text: LINK });
  await expect(title(page)).toHaveValue('<i>Example</i> page', { timeout: APP_LOAD_TIMEOUT });
  await expect(description(page)).toHaveValue(LINK);
  expect(await tasks(page, account)).toEqual([]);

  // Nothing is lost by a reload, and still nothing is made.
  await page.reload();
  await expect(title(page)).toHaveValue('<i>Example</i> page', { timeout: APP_LOAD_TIMEOUT });
  await description(page).fill(`Read this\n${LINK}`);
  await project(page).click();
  await capture(page).getByRole('option', { name: 'Throw' }).click();
  await expect(project(page)).toContainText('Throw');
  await capture(page).getByRole('button', { name: 'Create task' }).click();
  await expect(capture(page)).toHaveCount(0);
  await expect(taskTitle(page)).toHaveValue('<i>Example</i> page');
  await expect(page.getByRole('region', { name: 'Description' })).toContainText(LINK);
  await expect.poll(() => tasks(page, account)).toEqual(['<i>Example</i> page']);
  const [row] = await shapeRows(page.request, 'tasks', account.headers);
  expect(row?.id).toBe(id);
  expect(JSON.parse(String(row?.description))).toMatchObject([
    { content: [{ type: 'text', text: 'Read this' }] },
    { content: [{ type: 'link', href: LINK }] },
  ]);

  await page.goto(`/share?id=${id}`);
  await expectNothingWaits(page);
  expect(await tasks(page, account)).toHaveLength(1);
});

test('on a phone the window fits what was shared, just above the keyboard', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'The desktop window is a centred card');
  const account = await signUp(page);
  for (let n = 0; n < 9; n++) await addProject(page, account, `Project ${n}`, `PR${n}`);
  const screen = page.viewportSize()?.height ?? 0;
  const sheet = capture(page).getByRole('region', { name: 'New task' });
  const create = capture(page).getByRole('button', { name: 'Create task' });
  const box = async () => {
    const at = await sheet.boundingBox();
    return { top: at?.y ?? 0, bottom: (at?.y ?? 0) + (at?.height ?? 0) };
  };
  // The Android app overlays the keyboard and reports its height this way.
  const setKeyboard = (height: number) =>
    page.evaluate(
      (value) => document.documentElement.style.setProperty('--keyboard', `${value}px`),
      height,
    );

  await share(page, { title: 'Example', text: LINK });
  await expect(title(page)).toHaveValue('Example', { timeout: APP_LOAD_TIMEOUT });
  // The buttons clear the gesture bar, which the window reaches behind.
  const gestureBar = 24;
  await page.evaluate(
    (value) => document.documentElement.style.setProperty('--safe-area-inset-bottom', `${value}px`),
    gestureBar,
  );
  await expect
    .poll(async () => {
      const at = await create.boundingBox();
      return (at?.y ?? screen) + (at?.height ?? 0);
    })
    .toBeLessThanOrEqual(screen - gestureBar);
  for (const keyboard of [0, 320]) {
    await setKeyboard(keyboard);
    await expect.poll(async () => (await box()).bottom).toBeCloseTo(screen - keyboard, 0);
    const { top, bottom } = await box();
    expect(bottom - top).toBeLessThan(260);
  }

  // It grows with its content up to the top of the screen, and what no longer fits scrolls.
  await description(page).fill('A line\n'.repeat(80));
  await expect.poll(async () => (await box()).top).toBeLessThan(20);
  expect((await box()).top).toBeGreaterThanOrEqual(0);
  expect((await box()).bottom).toBeCloseTo(screen - 320, 0);
  await expect(create).toBeInViewport({ ratio: 1 });
  await project(page).click();
  await expect(capture(page).getByRole('option', { name: 'Project 0' })).toBeInViewport();
  await expect(create).toBeInViewport({ ratio: 1 });
});

test('a canceled share stays canceled, and the next one opens after it', async ({ page }) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await share(page, { text: 'First\nMore words' });
  await expect(title(page)).toHaveValue('First', { timeout: APP_LOAD_TIMEOUT });
  await expect(description(page)).toHaveValue('More words');
  // Another arrives before the first is dealt with.
  const second = await share(page, { text: `Second ${LINK}` });
  await expect(title(page)).toHaveValue('First', { timeout: APP_LOAD_TIMEOUT });
  await page.keyboard.press('Escape');
  await expect(title(page)).toHaveValue('Second');
  await expect(description(page)).toHaveValue(LINK);
  await page.keyboard.press('Escape');
  await expect(capture(page)).toHaveCount(0);
  await expect.poll(() => isDealtWith(page, second)).toBe(true);

  await page.goto(`/share?id=${second}`);
  await expectNothingWaits(page);
  expect(await tasks(page, account)).toEqual([]);
});

test('a share waits for a sign-in, through its page loads', async ({ page }) => {
  const account = await createAccount(page.request);
  await addProject(page, account, 'Catch', 'CAT');
  await page.context().clearCookies();
  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await share(page, { title: 'Example', url: LINK });
  await expect(page).toHaveURL(/\/login\?redirect=.*share/);
  await signIn(page, account);
  await expect(title(page)).toHaveValue('Example', { timeout: APP_LOAD_TIMEOUT });
  await expect(description(page)).toHaveValue(LINK);
});

test('a share for an account whose session has ended waits for that account', async ({ page }) => {
  const own = await createAccount(page.request);
  const other = await createAccount(page.request);
  await addProject(page, own, 'Catch', 'CAT');
  await addProject(page, other, 'Other', 'OTH');
  await page.context().clearCookies();
  await page.goto('/login');
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // As the app leaves it when the server ends a session (`endExpiredSession`).
  await page.evaluate((id) => localStorage.setItem('throw-expired-user', id), own.user.id);
  await share(page, { text: 'Private words' });
  await expect(page).toHaveURL(/\/login\?redirect=.*share/);
  await signIn(page, other);
  await expect(page.getByRole('heading', { name: 'Other', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expectNothingWaits(page);

  await page.goto('/login');
  await signIn(page, own);
  await expect(title(page)).toHaveValue('Private words', { timeout: APP_LOAD_TIMEOUT });
});

test('signing out takes the account’s shares along', async ({ page }) => {
  const own = await signUp(page);
  await addProject(page, own, 'Catch', 'CAT');
  const next = await createAccount(page.request);
  await addProject(page, next, 'Other', 'OTH');
  const claimed = await share(page, { text: 'Private words' });
  await expect(title(page)).toHaveValue('Private words', { timeout: APP_LOAD_TIMEOUT });
  // One that no page has taken yet.
  const unclaimed = await stage(page, { text: 'More of them' });
  await page.evaluate(async () => {
    const { signOutCurrentAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    void signOutCurrentAccount();
  });
  await expect(page).toHaveURL(/\/login$/, { timeout: APP_LOAD_TIMEOUT });
  await signIn(page, next);
  await expect(page.getByRole('heading', { name: 'Other', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expectNothingWaits(page);
  for (const id of [claimed, unclaimed]) {
    await page.goto(`/share?id=${id}`);
    await expect(page.getByText('This share is no longer on this device.')).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
  }
});

test('two tabs show a share once', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Tabs are the same on both layouts');
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await share(page, { text: 'Only once' });
  await expect(title(page)).toHaveValue('Only once', { timeout: APP_LOAD_TIMEOUT });
  const other = await page.context().newPage();
  await other.goto('/');
  await expect(other.getByRole('heading', { name: 'Catch', exact: true })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expectNothingWaits(other);
  await expect(capture(page)).toBeVisible();
  // It is not lost with the tab that had it.
  await page.close();
  await other.reload();
  await expect(title(other)).toHaveValue('Only once', { timeout: APP_LOAD_TIMEOUT });
});

test('a share is saved offline, and sent once', async ({ page }) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await waitForShapeRow(page, 'projects', 'Catch');
  await waitForShapeRow(page, 'statuses', 'backlog');
  await waitForDeviceSync(page);
  // The development server has no service worker, so only the API is cut off.
  await page.route('**/api/**', (route) => route.abort());
  await share(page, { title: 'Offline', text: LINK });
  await expect(title(page)).toHaveValue('Offline', { timeout: APP_LOAD_TIMEOUT });
  await capture(page).getByRole('button', { name: 'Create task' }).click();
  await expect(taskTitle(page)).toHaveValue('Offline');
  await page.reload();
  await expect(taskTitle(page)).toHaveValue('Offline', { timeout: APP_LOAD_TIMEOUT });
  await page.waitForTimeout(NOTHING_OPENS_MS);
  await expect(capture(page)).toHaveCount(0);
  expect(await tasks(page, account)).toEqual([]);
  await page.unroute('**/api/**');
  await expect.poll(() => tasks(page, account), { timeout: APP_LOAD_TIMEOUT }).toEqual(['Offline']);
});

test('shared files become one task with each of them, once', async ({ page }) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  const id = await share(page, {
    text: 'From the trip',
    files: [text('../../notes.txt'), text('list.txt'), text('extra.txt')],
  });
  await expect(title(page)).toHaveValue('From the trip', { timeout: APP_LOAD_TIMEOUT });
  await expect(fileList(page).getByRole('listitem')).toHaveCount(3);
  await fileList(page).getByRole('button', { name: 'Leave out extra.txt' }).click();
  await expect(fileList(page).getByRole('listitem')).toHaveCount(2);
  // Nothing is lost by a reload, and what was left out stays out.
  await expect.poll(() => inboxSize(page)).toBe(3);
  await page.reload();
  await expect(fileList(page).getByRole('listitem')).toHaveCount(2, { timeout: APP_LOAD_TIMEOUT });
  await capture(page).getByRole('button', { name: 'Create task' }).click();
  await expect(taskTitle(page)).toHaveValue('From the trip');
  await expect(taskFiles(page)).toContainText('notes.txt');
  await expect(taskFiles(page)).toContainText('list.txt');
  await expect
    .poll(() => onServer(page, account), { timeout: APP_LOAD_TIMEOUT })
    .toEqual([`list.txt ready ${id}`, `notes.txt ready ${id}`]);
  // Only the receipt is left.
  await expect.poll(() => inboxSize(page)).toBe(1);

  await page.goto(`/share?id=${id}`);
  await expectNothingWaits(page);
  expect(await tasks(page, account)).toEqual(['From the trip']);
  expect(await onServer(page, account)).toHaveLength(2);
});

test('files of an app that was closed before it attached them are attached once', async ({
  page,
}) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  const id = await share(page, { files: [text('a.txt'), text('b.txt')] });
  await expect(title(page)).toHaveAttribute('placeholder', '2 files', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await waitForDeviceSync(page);
  // The task is made and one file is attached, but the share does not know of either yet.
  await page.evaluate(async (id) => {
    const load = (name: string) => import(/* @vite-ignore */ `/src/lib/${name}.ts`);
    const { insertTask } = await load('tasks');
    const { projectsCollection, waitForPendingWritesStored } = await load('collections');
    const { addAttachment } = await load('attachments');
    const { getIncomingShare } = await load('shareInbox');
    insertTask([...projectsCollection.keys()][0], { id, title: '2 files' });
    await waitForPendingWritesStored();
    const [file] = (await getIncomingShare(id)).files;
    await addAttachment(id, new File(['x'.repeat(20)], file.name), null, file.id);
  }, id);
  await page.reload();
  await expect
    .poll(() => onServer(page, account), { timeout: APP_LOAD_TIMEOUT })
    .toEqual([`a.txt ready ${id}`, `b.txt ready ${id}`]);
  await expectNothingWaits(page);
  await expect.poll(() => inboxSize(page)).toBe(1);
  expect(await tasks(page, account)).toEqual(['2 files']);
});

test('shared files are kept offline, and sent with a connection', async ({ page }) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await waitForShapeRow(page, 'projects', 'Catch');
  await waitForShapeRow(page, 'statuses', 'backlog');
  await waitForDeviceSync(page);
  const api = await connection(page);
  api.down();
  const id = await share(page, { files: [text('Plan.txt')] });
  // Without words, the task is called after its files.
  await expect(title(page)).toHaveAttribute('placeholder', 'Plan', { timeout: APP_LOAD_TIMEOUT });
  await capture(page).getByRole('button', { name: 'Create task' }).click();
  await expect(taskTitle(page)).toHaveValue('Plan');
  await expect(taskFiles(page)).toContainText('Plan.txt');
  await expect.poll(() => isDealtWith(page, id)).toBe(true);
  await page.reload();
  await expect(taskFiles(page)).toContainText('Plan.txt', { timeout: APP_LOAD_TIMEOUT });
  expect(await onServer(page, account)).toEqual([]);
  await api.up(page);
  await expect
    .poll(() => onServer(page, account), { timeout: APP_LOAD_TIMEOUT })
    .toEqual([`Plan.txt ready ${id}`]);
});

test('a file the server would not take is refused, and a canceled share leaves none', async ({
  page,
}) => {
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  await page.route('**/api/attachments/limits*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), maxBytes: 1024 } });
  });
  const id = await share(page, { text: 'Words', files: [text('big.txt', 3000), text('ok.txt')] });
  await expect(page.getByText('“big.txt” was not attached')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByText('this server takes files up to 1 KB')).toBeVisible();
  await expect(fileList(page).getByRole('listitem')).toHaveCount(1);
  await expect(fileList(page)).toContainText('ok.txt');
  await expect.poll(() => inboxSize(page)).toBe(2);
  await title(page).press('Escape');
  await expect(capture(page)).toHaveCount(0);
  await expect.poll(() => isDealtWith(page, id)).toBe(true);
  expect(await inboxSize(page)).toBe(1);
  expect(await tasks(page, account)).toEqual([]);
});

test('a server without attachments still takes the words', async ({ page }) => {
  await page.route('**/api/compatibility', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: { ...body, attachments: undefined, attachmentSync: undefined },
    });
  });
  const account = await signUp(page);
  await addProject(page, account, 'Catch', 'CAT');
  const id = await share(page, { text: 'Only words', files: [text('a.txt')] });
  await expect(title(page)).toHaveValue('Only words', { timeout: APP_LOAD_TIMEOUT });
  await expect(capture(page).getByText('This server doesn’t take files.')).toBeVisible();
  await expect(fileList(page)).toHaveCount(0);
  await capture(page).getByRole('button', { name: 'Create task' }).click();
  await expect.poll(() => tasks(page, account)).toEqual(['Only words']);
  await expect.poll(() => isDealtWith(page, id)).toBe(true);
  expect(await inboxSize(page)).toBe(1);
});

test('a share waits for a first project', async ({ page }) => {
  const account = await signUp(page);
  await share(page, { text: 'Early' });
  await expect(page.getByText('Create a project to add what you shared.')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await addProject(page, account, 'Catch', 'CAT');
  await expect(title(page)).toHaveValue('Early', { timeout: APP_LOAD_TIMEOUT });
});

test('a share that cannot be opened says why', async ({ page }) => {
  await page.goto('/share?error=empty');
  await expect(page.getByText('The other app did not send anything.')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  // Only the app's own words: anyone can write an address.
  await page.goto('/share?error=Call%20this%20number');
  await expect(page.getByText('The other app did not send anything.')).toBeVisible();
  await expect(page.getByText('Call this number')).toHaveCount(0);
});

test.describe('the service worker of a production build', () => {
  test.skip(
    !process.env.E2E_PWA,
    'Set E2E_PWA=1, and E2E_BASE_URL to a production build with the API behind it',
  );

  test('takes a share offline, as the installed app’s share target', async ({ page, context }) => {
    test.setTimeout(8 * APP_LOAD_TIMEOUT);
    // Installed before signing in, as people do. Over HTTP/1.1 the signed-in app's live shapes hold
    // all six connections, and the service worker's downloads would wait for them.
    await page.goto('/login');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    const account = await signUp(page);
    for (const icon of ['stable', 'preview', 'dev']) {
      const manifest = await (await page.request.get(`/manifest-${icon}.webmanifest`)).json();
      expect(manifest.share_target).toMatchObject({
        action: '/share',
        method: 'POST',
        params: { files: [{ name: 'files', accept: ['*/*'] }] },
      });
    }
    await addProject(page, account, 'Catch', 'CAT');
    await expect(page.getByRole('heading', { name: 'Catch', exact: true })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    // Until the device has the board, it cannot open offline. The helpers that ask the app about
    // this import its source, which only the development server has.
    const board = page.getByRole('region', { name: 'active', exact: true });
    await expect(async () => {
      await context.setOffline(false);
      await page.reload();
      await expect(board).toBeVisible({ timeout: 10_000 });
      // It shows before it is saved.
      await page.waitForTimeout(2000);
      await context.setOffline(true);
      await page.reload();
      await expect(board).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 2 * APP_LOAD_TIMEOUT });
    // How a browser delivers to a share target.
    await page.evaluate((link) => {
      const form = document.createElement('form');
      form.action = '/share';
      form.method = 'POST';
      form.enctype = 'multipart/form-data';
      for (const [name, value] of [
        ['title', 'From another app'],
        ['text', ''],
        ['url', link],
      ] as const) {
        const input = document.createElement('input');
        input.name = name;
        input.value = value;
        form.append(input);
      }
      const files = document.createElement('input');
      files.type = 'file';
      files.name = 'files';
      files.multiple = true;
      const data = new DataTransfer();
      // Large enough that it is still being stored when the page opens.
      data.items.add(new File([new Uint8Array(30_000_000)], 'Clip.bin'));
      data.items.add(new File(['words'], 'Notes.txt', { type: 'text/plain' }));
      files.files = data.files;
      form.append(files);
      document.body.append(form);
      form.submit();
    }, LINK);
    await expect(title(page)).toHaveValue('From another app', { timeout: APP_LOAD_TIMEOUT });
    await expect(description(page)).toHaveValue(LINK);
    await expect(fileList(page).getByRole('listitem')).toHaveCount(2);
    await expect(capture(page).getByText('Getting the files')).toHaveCount(0);
    await capture(page).getByRole('button', { name: 'Create task' }).click();
    await expect(taskTitle(page)).toHaveValue('From another app');
    await expect(taskFiles(page)).toContainText('Notes.txt');
    await expect.poll(() => inboxSize(page)).toBe(1);
    await page.reload();
    await expect(taskTitle(page)).toHaveValue('From another app', { timeout: APP_LOAD_TIMEOUT });
    await context.setOffline(false);
    await expect
      .poll(() => tasks(page, account), { timeout: APP_LOAD_TIMEOUT })
      .toEqual(['From another app']);
    await expect
      .poll(async () => (await onServer(page, account)).map((file) => file.split(' ', 2)), {
        // Each request waits for a live shape to give up its connection, up to 20 seconds.
        timeout: 4 * APP_LOAD_TIMEOUT,
      })
      .toEqual([
        ['Clip.bin', 'ready'],
        ['Notes.txt', 'ready'],
      ]);
  });
});

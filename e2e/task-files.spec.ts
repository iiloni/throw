import { connection, holdUploads, refuseFiles, waitForFilesSync } from './attachment-helpers';
import { workspaceFixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, waitForCommentsSync, waitForDeviceSync } from './helpers';

// The interface of files on tasks and comments (ADR 0025), in both layouts. `attachments.spec.ts`
// covers how they are sent and kept.
test.beforeEach(() => test.slow());

type Sample = { name: string; mimeType: string; buffer: Buffer };

/** A small picture, made by the browser so that it can draw it. */
async function picture(page: Page, name: string, color = 'teal'): Promise<Sample> {
  const base64 = await page.evaluate((color) => {
    const canvas = document.createElement('canvas');
    canvas.width = 80;
    canvas.height = 60;
    const context = canvas.getContext('2d')!;
    context.fillStyle = color;
    context.fillRect(0, 0, 80, 60);
    return canvas.toDataURL('image/png').split(',')[1]!;
  }, color);
  return { name, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}
const text = (name: string, size = 20): Sample => ({
  name,
  mimeType: 'text/plain',
  buffer: Buffer.alloc(size, 'a'),
});

async function openTask(page: Page) {
  const fixture = await workspaceFixture(page);
  await waitForDeviceSync(page);
  await waitForFilesSync(page);
  await page.getByRole('article', { name: /Bake bread$/ }).click();
  await expect(control(page)).toBeVisible();
  return { ...fixture, taskId: fixture.ids['Bake bread']! };
}

const control = (page: Page) =>
  page.locator('[data-task-drawer]').getByRole('button', { name: 'Attach files' });
const section = (page: Page) => page.getByRole('region', { name: 'Files', exact: true });
const item = (list: Locator, name: string) =>
  list.getByRole('listitem').filter({ has: list.page().getByRole('button', { name }) });

/** Opens the system's picker with `open`, and picks files in it. */
async function choose(page: Page, open: () => Promise<void>, files: Sample[]) {
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), open()]);
  await chooser.setFiles(files);
}

/** Attaches files from the dock: at once with a mouse, through a panel with a finger. */
async function attach(page: Page, isMobile: boolean, files: Sample[]) {
  if (isMobile) await control(page).click();
  await choose(
    page,
    () =>
      isMobile
        ? page.getByRole('button', { name: 'Files', exact: true }).click()
        : control(page).click(),
    files,
  );
}

async function manage(page: Page, list: Locator, name: string, action: string) {
  await list.getByRole('button', { name: `Manage ${name}` }).click();
  await page.getByRole('menuitem', { name: action }).click();
}

const onServer = async (page: Page, headers: Record<string, string>) =>
  (await shapeRows(page.request, 'attachments', headers)).map(({ name, status }) => [name, status]);

/** Drops or holds files over an element, or pastes them, as a browser tells of it. */
const give = (target: Locator, type: 'dragover' | 'drop' | 'paste', name: string) =>
  target.evaluate(
    (element, { type, name }) => {
      const data = new DataTransfer();
      data.items.add(new File(['made up'], name, { type: 'text/plain' }));
      const init = { bubbles: true, cancelable: true };
      if (type !== 'paste')
        return void element.dispatchEvent(new DragEvent(type, { ...init, dataTransfer: data }));
      const paste = new ClipboardEvent('paste', init);
      // Firefox leaves the clipboard of an event made by a page empty.
      Object.defineProperty(paste, 'clipboardData', { value: data });
      element.dispatchEvent(paste);
    },
    { type, name },
  );

test('attaches files from the dock, renames one and shows them after a reload', async ({
  page,
  isMobile,
}) => {
  const { headers } = await openTask(page);
  await expect(section(page)).toHaveCount(0);
  await attach(page, isMobile, [await picture(page, 'wall.png'), text('costs.txt')]);
  await expect(section(page).getByRole('heading')).toHaveText('Files · 2');
  const tile = item(section(page), 'wall.png');
  await expect(tile.locator('img')).toBeVisible();
  await expect
    .poll(() => tile.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
  await expect(item(section(page), 'costs.txt')).toContainText('20 bytes');

  await manage(page, section(page), 'wall.png', 'Rename');
  const name = page.getByRole('textbox', { name: 'File name' });
  await expect(name).toBeFocused();
  // The extension stays unless it is changed too.
  await page.keyboard.type('north wall');
  await expect(name).toHaveValue('north wall.png');
  await page.keyboard.press('Enter');
  await expect(name).toHaveCount(0);
  await expect(item(section(page), 'north wall.png')).toBeVisible();
  await expect
    .poll(async () => (await onServer(page, headers)).sort(), { timeout: 60_000 })
    .toEqual([
      ['costs.txt', 'ready'],
      ['north wall.png', 'ready'],
    ]);

  await page.reload();
  await expect(item(section(page), 'north wall.png').locator('img')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

test('says why files wait offline, and sends them once back online', async ({ page, isMobile }) => {
  const { headers } = await openTask(page);
  const server = await connection(page);
  server.down();
  await attach(page, isMobile, [text('notes.txt')]);
  const file = item(section(page), 'notes.txt');
  await expect(file).toContainText('Waiting', { timeout: 30_000 });
  await expect(section(page).getByRole('status')).toContainText('1 file is kept here.', {
    timeout: 30_000,
  });
  await server.up(page);
  await expect
    .poll(() => onServer(page, headers), { timeout: 60_000 })
    .toEqual([['notes.txt', 'ready']]);
  await expect(section(page).getByRole('status')).toBeEmpty();
  await expect(file).not.toContainText('Waiting');
});

test('shows progress, and why the server refused a file until it is tried again', async ({
  page,
  isMobile,
}) => {
  await openTask(page);
  const accept = await refuseFiles(page, 422, 'TYPE_REFUSED');
  await attach(page, isMobile, [text('odd.txt')]);
  const file = section(page).getByRole('listitem').filter({ hasText: 'odd.txt' });
  const again = file.getByRole('button', { name: 'Try again' });
  await expect(again).toBeVisible({ timeout: 30_000 });
  await expect(file).toContainText('No: TYPE_REFUSED');
  const uploads = await holdUploads(page);
  accept();
  await again.click();
  await expect(section(page).getByRole('progressbar', { name: 'Uploading odd.txt' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(again).toHaveCount(0);
  uploads.release();
  for (const route of uploads.held) await route.fallback();
  await expect(section(page).getByRole('progressbar')).toHaveCount(0, { timeout: 60_000 });
});

test('refuses a file that is too large before it is added', async ({ page, isMobile }) => {
  await openTask(page);
  await page.route('**/api/attachments/limits?*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), maxBytes: 1024 } });
  });
  await attach(page, isMobile, [text('small.txt'), text('large.txt', 2048)]);
  await expect(page.getByText('“large.txt” was not attached')).toBeVisible();
  await expect(page.getByText('this server takes files up to 1 KB')).toBeVisible();
  await expect(section(page).getByRole('heading')).toHaveText('Files · 1');
});

test('removes a file with undo, and finishes a removal that a reload interrupted', async ({
  page,
  isMobile,
}) => {
  const { headers } = await openTask(page);
  await attach(page, isMobile, [text('keep.txt'), text('drop.txt')]);
  await expect
    .poll(() => onServer(page, headers), { timeout: 60_000 })
    .toEqual([
      ['keep.txt', 'ready'],
      ['drop.txt', 'ready'],
    ]);
  await manage(page, section(page), 'drop.txt', 'Remove');
  await expect(section(page).getByRole('heading')).toHaveText('Files · 1');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(section(page).getByRole('heading')).toHaveText('Files · 2');
  expect(await onServer(page, headers)).toHaveLength(2);

  await manage(page, section(page), 'drop.txt', 'Remove');
  await expect(section(page).getByRole('heading')).toHaveText('Files · 1');
  // The page goes while it still offers Undo. The next one hides the file, and removes it when due.
  await page.reload();
  await expect(section(page).getByRole('heading')).toHaveText('Files · 1', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(section(page).getByRole('listitem')).toHaveCount(1);
  await expect
    .poll(() => onServer(page, headers), { timeout: 60_000 })
    .toEqual([['keep.txt', 'ready']]);
});

test('sends files with a comment, also without text, and quotes it in a reply', async ({
  page,
  isMobile,
}) => {
  const { headers } = await openTask(page);
  await waitForCommentsSync(page);
  await page.getByRole('button', { name: /^Write a comment/ }).click();
  const composer = page.getByRole('region', { name: 'Comment editor' });
  const attachButton = composer.getByRole('button', { name: 'Attach files' });
  const send = composer.getByRole('button', { name: 'Send' });
  await expect(send).toBeDisabled();
  if (isMobile) await attachButton.click();
  await choose(
    page,
    () => (isMobile ? page.getByRole('menuitem', { name: 'Files' }).click() : attachButton.click()),
    [await picture(page, 'sketch.png'), text('extra.txt')],
  );
  await composer.getByRole('button', { name: 'Leave out extra.txt' }).click();
  await expect(composer.getByRole('listitem')).toHaveCount(1);
  await send.click();

  const comment = page.getByRole('article', { name: 'You commented' });
  await expect(comment.getByRole('button', { name: /^Open sketch\.png/ })).toBeVisible();
  // It is the comment's file, not the task's.
  await expect(section(page)).toHaveCount(0);
  await expect
    .poll(() => onServer(page, headers), { timeout: 60_000 })
    .toEqual([['sketch.png', 'ready']]);
  await comment.hover();
  await comment.getByRole('button', { name: 'Reply' }).click();
  await expect(page.getByText('Attached files', { exact: false }).first()).toBeVisible();
});

test('takes dropped and pasted files, for the comment being written or the task', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'A phone has nothing to drop files from.');
  await openTask(page);
  const title = page.getByRole('textbox', { name: 'Task title' });
  await give(title, 'dragover', 'held.txt');
  await expect(page.getByText('Drop to attach to')).toBeVisible();
  await give(title, 'drop', 'dropped.txt');
  await expect(item(section(page), 'dropped.txt')).toBeVisible();
  await expect(page.getByText('Drop to attach to')).toHaveCount(0);
  await give(page.locator('body'), 'paste', 'pasted.txt');
  await expect(item(section(page), 'pasted.txt')).toBeVisible();

  await page.getByRole('button', { name: /^Write a comment/ }).click();
  const composer = page.getByRole('region', { name: 'Comment editor' });
  const editor = composer.locator('[contenteditable="true"]');
  await expect(editor).toBeVisible();
  await give(editor, 'drop', 'reply.txt');
  await expect(composer.getByRole('button', { name: 'Leave out reply.txt' })).toBeVisible();
  await expect(section(page).getByRole('heading')).toHaveText('Files · 2');
  // One dropped beside every place that takes files changes nothing.
  await give(page.getByRole('heading', { level: 1 }).first(), 'drop', 'stray.txt');
  await expect(section(page).getByRole('heading')).toHaveText('Files · 2');
});

test('moves a task’s files into the side column of a wide pane', async ({ page, isMobile }) => {
  test.skip(isMobile, 'A phone has no side column.');
  await page.setViewportSize({ width: 1500, height: 900 });
  await openTask(page);
  await attach(page, isMobile, [await picture(page, 'wall.png'), text('costs.txt')]);
  await expect(page.locator('[data-fold="files"]').getByRole('region')).toBeVisible();
  await page.getByRole('button', { name: 'Expand task' }).click();
  const column = page.getByRole('complementary', { name: 'Task sidebar' });
  await expect(column.getByRole('region', { name: 'Files' })).toBeVisible();
  // Only one copy can be reached.
  await expect(section(page)).toHaveCount(1);
  await expect(item(column, 'wall.png').locator('img')).toBeVisible();
});

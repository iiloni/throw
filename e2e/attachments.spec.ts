import { randomUUID } from 'node:crypto';
import { holdUploads, refuseFiles, waitForFilesSync } from './attachment-helpers';
import { taskRow, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  beginSignOut,
  createAccount,
  shapeRows,
  waitForCommentsSync,
  waitForDeviceSync,
} from './helpers';
import { cutOffServer } from './server-connection';

// Files on tasks and comments (ADR 0025), through the app's own actions. None of it depends on the
// layout; `task-files.spec.ts` drives the interface.
test.beforeEach(({ isMobile }) => {
  test.skip(isMobile, 'Uploads and copies do not depend on the layout.');
  test.slow();
});

type Shown = {
  id: string;
  name: string;
  status: string;
  hasPreview: boolean;
  commentId: string | null;
  upload: { state: string; reason?: string; code?: string; progress?: number } | null;
};

/**
 * Attaches a file as the picker will. An `image` is a real PNG with some noise in it, and anything
 * else is `size` bytes.
 */
const attach = (
  page: Page,
  taskId: string,
  name: string,
  { commentId = null, size = 0 }: { commentId?: string | null; size?: number } = {},
) =>
  page.evaluate(
    async ({ taskId, name, commentId, size }) => {
      const { addAttachment } = await import(/* @vite-ignore */ '/src/lib/attachments.ts');
      let file = new File([new Uint8Array(size).fill(7)], name, { type: 'text/html' });
      if (size === 0) {
        const canvas = document.createElement('canvas');
        canvas.width = 40;
        canvas.height = 30;
        const context = canvas.getContext('2d')!;
        context.fillStyle = 'teal';
        context.fillRect(0, 0, 40, 30);
        const blob = await new Promise<Blob>((resolve) =>
          canvas.toBlob((made) => resolve(made!), 'image/png'),
        );
        file = new File([blob], name, { type: 'image/png' });
      }
      return (await addAttachment(taskId, file, commentId)) as string;
    },
    { taskId, name, commentId, size },
  );

const files = (page: Page, taskId: string): Promise<Shown[]> =>
  page.evaluate(async (taskId) => {
    const { readTaskAttachments } = await import(/* @vite-ignore */ '/src/lib/attachments.ts');
    return readTaskAttachments(taskId);
  }, taskId);

const shownFiles = async (page: Page, taskId: string) =>
  (await files(page, taskId)).map(({ name, status, upload }) => [
    name,
    status,
    upload?.state ?? null,
  ]);

const act = (
  page: Page,
  action: 'removeAttachment' | 'renameAttachment' | 'retryAttachment',
  id: string,
  name?: string,
) =>
  page.evaluate(
    async ({ action, id, name }) => {
      const actions = await import(/* @vite-ignore */ '/src/lib/attachments.ts');
      await actions[action](id, name);
    },
    { action, id, name },
  );

/** Finds what to show for a file as its hook does, and draws it. Null when there is nothing. */
const drawn = (page: Page, taskId: string, id: string, variant: 'preview' | 'original') =>
  page.evaluate(
    async ({ taskId, id, variant }) => {
      const { findAttachmentSource, readTaskAttachments } = await import(
        /* @vite-ignore */ '/src/lib/attachments.ts'
      );
      const file = readTaskAttachments(taskId).find((each: { id: string }) => each.id === id);
      const url: string | null = file ? await findAttachmentSource(file, variant) : null;
      if (!url) return null;
      const image = new Image();
      image.src = url;
      await image.decode();
      return { isLocal: url.startsWith('blob:'), width: image.naturalWidth };
    },
    { taskId, id, variant },
  );

/** What the device keeps of an account's files: the ones on their way, and copies of any. */
const kept = (page: Page, userId: string) =>
  page.evaluate(async (userId) => {
    const name = `throw-files-${userId}`;
    if (!(await indexedDB.databases()).some((database) => database.name === name)) return null;
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const keys = (store: string) =>
      new Promise<string[]>((resolve, reject) => {
        const request = database.transaction(store).objectStore(store).getAllKeys();
        request.onsuccess = () => resolve(request.result.map(String));
        request.onerror = () => reject(request.error);
      });
    try {
      return { uploads: await keys('uploads'), files: await keys('files') };
    } finally {
      database.close();
    }
  }, userId);

/** What signing an account out would warn about. */
const unsyncedChanges = (page: Page, userId: string): Promise<number> =>
  page.evaluate(async (userId) => {
    const { getAccounts } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const { unsyncedChanges } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    return unsyncedChanges(
      getAccounts().find((each: { user: { id: string } }) => each.user.id === userId),
    );
  }, userId);

const serverFiles = async (page: Page, headers: Record<string, string>) =>
  (await shapeRows(page.request, 'attachments', headers)).map(({ name, status }) => [name, status]);

/** The original as the server has it. */
async function download(page: Page, headers: Record<string, string>, id: string) {
  const access = await page.request.post('/api/attachments/access', {
    headers,
    data: { ids: [id] },
  });
  const { links } = (await access.json()) as { links: { path: string }[] };
  return (await page.request.get(links[0]!.path)).body();
}

/**
 * Waits until the device has saved what a board needs, and `fileIds`. They show before that, and a
 * reload offline finds only what was saved.
 */
const waitForSavedRows = (page: Page, fileIds: string[] = []) =>
  expect
    .poll(
      () =>
        page.evaluate(async (fileIds) => {
          const collections = await import(/* @vite-ignore */ '/src/lib/collections.ts');
          const saved = async (name: string) => {
            const { id, config } = collections[name];
            const rows: { value: { id: string } }[] = await config.persistence.adapter.scanRows(id);
            return rows.map(({ value }) => value.id);
          };
          for (const name of [
            'workspacesCollection',
            'projectsCollection',
            'statusesCollection',
            'tasksCollection',
          ])
            if (!(await saved(name)).length) return false;
          const files = await saved('attachmentsCollection');
          return fileIds.every((id) => files.includes(id));
        }, fileIds),
      { timeout: 2 * APP_LOAD_TIMEOUT },
    )
    .toBe(true);

const rename = (page: Page, id: string, title: string) =>
  page.evaluate(
    async ({ id, title }) => {
      const { updateTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
      updateTask(id, { title });
    },
    { id, title },
  );

const openBoard = async (page: Page, title = 'Water tomatoes') =>
  expect(page.getByRole('article', { name: new RegExp(`${title}$`) })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

test('a file added offline shows at once and after a reload, and is sent once back online', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForSavedRows(page);
  const server = await cutOffServer(page);

  const id = await attach(page, taskId, 'bread.png');
  await expect.poll(() => shownFiles(page, taskId)).toEqual([['bread.png', 'pending', 'waiting']]);
  expect(await drawn(page, taskId, id, 'preview')).toEqual({ isLocal: true, width: 40 });

  await page.reload();
  await openBoard(page);
  await expect.poll(() => shownFiles(page, taskId)).toEqual([['bread.png', 'pending', 'waiting']]);
  expect(await drawn(page, taskId, id, 'original')).toEqual({ isLocal: true, width: 40 });

  await server.up({ online: true });
  await expect
    .poll(() => shownFiles(page, taskId), { timeout: 60_000 })
    .toEqual([['bread.png', 'ready', null]]);
  await expect.poll(async () => (await files(page, taskId))[0]?.hasPreview).toBe(true);
  // The device goes on showing its own copy, and has nothing left to send.
  await expect
    .poll(() => kept(page, fixture.user.id), { timeout: 40_000 })
    .toEqual({ uploads: [], files: [id] });
  expect((await download(page, fixture.headers, id)).subarray(1, 4).toString()).toBe('PNG');
});

test('another device gets the file, and keeps its preview for offline', async ({
  page,
  browser,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  const id = await attach(page, taskId, 'bread.png');
  await expect.poll(() => shownFiles(page, taskId)).toEqual([['bread.png', 'ready', null]]);

  const state = await page.context().storageState();
  const context = await browser.newContext({ storageState: state, baseURL: page.url() });
  try {
    const other = await context.newPage();
    await other.goto(page.url());
    await openBoard(other);
    await expect
      .poll(() => shownFiles(other, taskId), { timeout: 60_000 })
      .toEqual([['bread.png', 'ready', null]]);
    expect(await drawn(other, taskId, id, 'preview')).toEqual({ isLocal: true, width: 40 });
    // The original is not fetched before it is asked for, and then only read through a link.
    expect(await drawn(other, taskId, id, 'original')).toEqual({ isLocal: false, width: 40 });
    expect(await kept(other, fixture.user.id)).toEqual({ uploads: [], files: [`${id}:preview`] });

    await waitForSavedRows(other, [id]);
    const server = await cutOffServer(other);
    await other.reload();
    await openBoard(other);
    await expect.poll(() => shownFiles(other, taskId)).toEqual([['bread.png', 'ready', null]]);
    expect(await drawn(other, taskId, id, 'preview')).toEqual({ isLocal: true, width: 40 });
    await server.up({ online: true });

    // Removed on one, it goes from the other with its copy.
    await act(page, 'removeAttachment', id);
    await expect.poll(() => shownFiles(other, taskId), { timeout: 60_000 }).toEqual([]);
    await expect
      .poll(() => kept(other, fixture.user.id), { timeout: 40_000 })
      .toEqual({ uploads: [], files: [] });
  } finally {
    await context.close();
  }
});

test('files wait for the task and comment they are on', async ({ page }) => {
  const fixture = await workspaceFixture(page);
  await waitForDeviceSync(page);
  await waitForCommentsSync(page);
  const server = await cutOffServer(page);
  const { taskId, commentId } = await page.evaluate(async (projectId) => {
    const { createTask } = await import(/* @vite-ignore */ '/src/lib/tasks.ts');
    const { addComment } = await import(/* @vite-ignore */ '/src/lib/comments.ts');
    const taskId: string = createTask(projectId, { title: 'Made offline' });
    const commentId: string = addComment(taskId, [
      { type: 'paragraph', content: [{ type: 'text', text: 'See this' }] },
    ]);
    return { taskId, commentId };
  }, fixture.projectIds.Garden!);
  await attach(page, taskId, 'task.png');
  await attach(page, taskId, 'comment.png', { commentId });
  await server.up({ online: true });
  await expect
    .poll(async () => (await serverFiles(page, fixture.headers)).sort(), { timeout: 60_000 })
    .toEqual([
      ['comment.png', 'ready'],
      ['task.png', 'ready'],
    ]);
  const rows = await files(page, taskId);
  expect(rows.map((file) => file.commentId)).toEqual([null, commentId]);
});

test('tabs share the uploads, and one goes on when the other closes halfway', async ({
  page,
  context,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await openBoard(second);
  const uploads = await holdUploads(context);

  await attach(page, taskId, 'first.bin', { size: 300_000 });
  await expect.poll(() => uploads.held.length).toBe(1);
  await attach(second, taskId, 'second.bin', { size: 300_000 });
  // Both tabs show both files, and only one tab sends.
  for (const tab of [page, second])
    await expect
      .poll(() => shownFiles(tab, taskId))
      .toEqual([
        ['first.bin', 'pending', 'uploading'],
        ['second.bin', 'pending', 'waiting'],
      ]);
  expect(uploads.held).toHaveLength(1);

  uploads.release();
  await page.close();
  await expect
    .poll(() => shownFiles(second, taskId), { timeout: 60_000 })
    .toEqual([
      ['first.bin', 'ready', null],
      ['second.bin', 'ready', null],
    ]);
  expect((await serverFiles(second, fixture.headers)).sort()).toEqual([
    ['first.bin', 'ready'],
    ['second.bin', 'ready'],
  ]);
  await expect
    .poll(async () => (await kept(second, fixture.user.id))?.uploads, { timeout: 40_000 })
    .toEqual([]);
});

test('a server without room for files still gets the other changes', async ({ page }) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const allow = await refuseFiles(page, 507, 'NO_SPACE');
  await attach(page, taskId, 'bread.png');
  await expect
    .poll(async () => (await files(page, taskId))[0]?.upload)
    .toEqual({ state: 'waiting', reason: 'no-space' });
  await rename(page, taskId, 'Bake rye bread');
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, taskId))?.title)
    .toBe('Bake rye bread');
  allow();
  // It would try again by itself; a new start does so at once.
  await page.reload();
  await expect
    .poll(() => serverFiles(page, fixture.headers), { timeout: 60_000 })
    .toEqual([['bread.png', 'ready']]);
});

test('a refused file stays with the reason until it is tried again or removed', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const allow = await refuseFiles(page, 413, 'TOO_LARGE');
  const id = await attach(page, taskId, 'bread.png');
  const other = await attach(page, taskId, 'crumbs.png');
  const failed = { state: 'failed', code: 'TOO_LARGE', message: 'No: TOO_LARGE' };
  await expect
    .poll(async () => (await files(page, taskId)).map(({ upload }) => upload))
    .toEqual([failed, failed]);
  await page.reload();
  await openBoard(page);
  await expect
    .poll(async () => (await files(page, taskId)).map(({ upload }) => upload))
    .toEqual([failed, failed]);
  allow();
  await act(page, 'retryAttachment', id);
  await act(page, 'removeAttachment', other);
  await expect
    .poll(() => shownFiles(page, taskId), { timeout: 60_000 })
    .toEqual([['bread.png', 'ready', null]]);
  await expect
    .poll(async () => (await kept(page, fixture.user.id))?.files, { timeout: 40_000 })
    .toEqual([id]);
});

test('files wait on the device for a server that takes them', async ({ page }) => {
  const asked: string[] = [];
  page.on('request', (request) => {
    if (/attachments/.test(new URL(request.url()).pathname) && request.url().includes('/api/'))
      asked.push(request.url());
  });
  // Without a volume, then without the feature: what an older server says.
  let without: string[] = ['attachments'];
  await page.route('**/api/compatibility', async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as Record<string, unknown>;
    for (const capability of without) delete answer[capability];
    await route.fulfill({ response, json: answer });
  });
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForFilesSync(page);
  asked.length = 0;
  await attach(page, taskId, 'bread.png');
  await expect
    .poll(async () => (await files(page, taskId))[0]?.upload)
    .toEqual({ state: 'waiting', reason: 'no-storage' });
  expect(asked.filter((url) => !url.includes('/shapes/'))).toEqual([]);

  // From the first request on: a production build asks for a table's changes only once in 20 seconds.
  without = ['attachments', 'attachmentSync'];
  const board = page.url();
  await page.goto('about:blank');
  asked.length = 0;
  await page.goto(board);
  await openBoard(page);
  await expect
    .poll(async () => (await files(page, taskId))[0]?.upload)
    .toEqual({ state: 'waiting', reason: 'no-storage' });
  await rename(page, taskId, 'Bake rye bread');
  await expect
    .poll(async () => (await taskRow(page, fixture.headers, taskId))?.title)
    .toBe('Bake rye bread');
  expect(asked).toEqual([]);

  without = [];
  await page.reload();
  await expect
    .poll(() => serverFiles(page, fixture.headers), { timeout: 60_000 })
    .toEqual([['bread.png', 'ready']]);
});

test('a file removed while it uploads leaves nothing behind', async ({ page }) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForFilesSync(page);
  const uploads = await holdUploads(page);
  const id = await attach(page, taskId, 'wrong.bin', { size: 300_000 });
  await expect.poll(() => uploads.held.length).toBe(1);
  await expect.poll(() => serverFiles(page, fixture.headers)).toEqual([['wrong.bin', 'pending']]);

  // Not `cutOffServer`, which would end the upload before the file is removed.
  let isDown = true;
  await page.route('**/api/**', (route) =>
    isDown ? route.abort('connectionrefused') : route.fallback(),
  );
  await act(page, 'removeAttachment', id);
  expect(await shownFiles(page, taskId)).toEqual([]);
  expect((await kept(page, fixture.user.id))?.files).toEqual([]);
  // Signing out now would leave the file on the server.
  expect(await unsyncedChanges(page, fixture.user.id)).toBe(1);
  isDown = false;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => serverFiles(page, fixture.headers)).toEqual([]);
  await expect
    .poll(() => kept(page, fixture.user.id), { timeout: 40_000 })
    .toEqual({ uploads: [], files: [] });
  expect(await unsyncedChanges(page, fixture.user.id)).toBe(0);
  // Its row was here while it was sent. It does not come back.
  expect(await shownFiles(page, taskId)).toEqual([]);
  // The queue goes on with the next.
  uploads.release();
  await attach(page, taskId, 'right.bin', { size: 1000 });
  await expect
    .poll(() => serverFiles(page, fixture.headers), { timeout: 60_000 })
    .toEqual([['right.bin', 'ready']]);
});

test('renaming and removing work offline, whether or not the file was sent', async ({ page }) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForFilesSync(page);
  const sent = await attach(page, taskId, 'sent.png');
  const gone = await attach(page, taskId, 'gone.png');
  await expect
    .poll(async () => (await kept(page, fixture.user.id))?.uploads, { timeout: 60_000 })
    .toEqual([]);

  const server = await cutOffServer(page);
  const waiting = await attach(page, taskId, 'waiting.png');
  await act(page, 'renameAttachment', sent, 'sent as this.png');
  await act(page, 'renameAttachment', waiting, 'never/that.png');
  await act(page, 'removeAttachment', gone);
  const names = ['sent as this.png', 'never_that.png'];
  await expect.poll(async () => (await files(page, taskId)).map(({ name }) => name)).toEqual(names);

  await server.up({ online: true });
  await expect
    .poll(async () => (await serverFiles(page, fixture.headers)).sort(), { timeout: 60_000 })
    .toEqual([
      ['never_that.png', 'ready'],
      ['sent as this.png', 'ready'],
    ]);
  await expect.poll(async () => (await files(page, taskId)).map(({ name }) => name)).toEqual(names);
});

test('a file goes with its task or workspace, whether or not it was sent', async ({ page }) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  const purged = fixture.ids['Water tomatoes']!;
  await waitForFilesSync(page);
  const uploads = await holdUploads(page);
  const id = await attach(page, taskId, 'waiting.bin', { size: 1000 });
  await expect.poll(() => uploads.held.length).toBe(1);
  await attach(page, purged, 'purged.bin', { size: 1000 });

  // On another device.
  const { headers } = fixture;
  await page.request.patch(`/api/tasks/${purged}`, {
    headers,
    data: { changeId: randomUUID(), changes: { trashed: { before: false, after: true } } },
  });
  const purge = await page.request.delete(`/api/tasks/${purged}`, { headers });
  expect(purge.ok()).toBe(true);
  uploads.release();
  await uploads.held[0]!.abort();
  await expect
    .poll(() => kept(page, fixture.user.id), { timeout: 60_000 })
    .toEqual({ uploads: [], files: [id] });

  const again = await holdUploads(page);
  await attach(page, taskId, 'late.bin', { size: 1000 });
  await expect.poll(() => again.held.length).toBe(1);
  const left = await page.request.delete(`/api/workspaces/${fixture.workspaceId}`, { headers });
  expect(left.ok()).toBe(true);
  again.release();
  await again.held[0]!.abort();
  await expect
    .poll(() => kept(page, fixture.user.id), { timeout: 60_000 })
    .toEqual({ uploads: [], files: [] });
});

test('files of an account never reach another one, and go when it signs out', async ({ page }) => {
  const first = await workspaceFixture(page);
  const taskId = first.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const second = await createAccount(page.request);
  // Every request about files, by the session it is made with.
  const sessions = new Set<string | undefined>();
  let isDown = true;
  await page.route('**/api/attachments**', (route) => {
    sessions.add(route.request().headers().authorization);
    return isDown ? route.abort('connectionrefused') : route.fallback();
  });
  const id = await attach(page, taskId, 'private.png');
  await expect.poll(() => sessions.size).toBe(1);

  await page.evaluate(
    async ({ account, first }) => {
      localStorage.setItem('throw-accounts', JSON.stringify([first, account]));
      const { switchAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
      void switchAccount(account.user.id);
    },
    {
      account: { user: second.user, token: second.token },
      first: { user: first.user, token: first.token },
    },
  );
  await expect(page.getByText(`Switched to ${second.email}`)).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await waitForFilesSync(page);
  isDown = false;
  expect(await shownFiles(page, taskId)).toEqual([]);
  expect((await kept(page, second.user.id))?.uploads ?? []).toEqual([]);
  // Still there for when its account is back.
  expect(await kept(page, first.user.id)).toEqual({ uploads: [id], files: [id] });
  expect([...sessions]).toEqual([first.headers.Authorization]);
  expect(await serverFiles(page, second.headers)).toEqual([]);

  // Signing out counts what it would delete, and leaves nothing.
  expect(await unsyncedChanges(page, first.user.id)).toBe(1);
  await page.evaluate(async (userId) => {
    const { getAccounts } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const { signOutAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    await signOutAccount(
      getAccounts().find((each: { user: { id: string } }) => each.user.id === userId),
    );
  }, first.user.id);
  await expect.poll(() => kept(page, first.user.id)).toBeNull();
  expect([...sessions]).toEqual([first.headers.Authorization]);
});

test('signing out deletes the files of every tab, one that is sending them included', async ({
  page,
  context,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  const second = await context.newPage();
  await second.goto(page.url());
  await openBoard(second);
  const uploads = await holdUploads(context);
  await attach(page, taskId, 'private.bin', { size: 300_000 });
  await expect.poll(() => uploads.held.length).toBe(1);
  await second.evaluate(async () => {
    const { signOutCurrentAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    void signOutCurrentAccount();
  });
  for (const tab of [second, page]) {
    await expect(tab).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
    await expect(tab.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  }
  await expect.poll(() => kept(page, fixture.user.id)).toBeNull();
});

test('files are not sent while their account signs out, and go soon if it stays', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  await waitForFilesSync(page);
  const asked: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'GET' && request.url().includes('/api/attachments'))
      asked.push(request.method());
  });
  const uploads = await holdUploads(page);
  const first = await attach(page, taskId, 'first.bin', { size: 300_000 });
  await expect.poll(() => uploads.held.length).toBe(1);
  const second = await attach(page, taskId, 'second.bin', { size: 300_000 });
  const stopped = page.waitForEvent(
    'requestfailed',
    (request) => request === uploads.held[0]!.request(),
  );
  const signOut = await beginSignOut(page, fixture.user.id);
  // The one on its way stops, and the next does not begin.
  await stopped;
  asked.length = 0;
  uploads.release();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await page.waitForTimeout(3000);
  expect(asked).toEqual([]);
  expect((await kept(page, fixture.user.id))?.uploads.sort()).toEqual([first, second].sort());

  await signOut.callOff();
  await expect
    .poll(() => shownFiles(page, taskId), { timeout: 2 * APP_LOAD_TIMEOUT })
    .toEqual([
      ['first.bin', 'ready', null],
      ['second.bin', 'ready', null],
    ]);
});

test('signing out deletes the files though the database of the device never closes', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  const taskId = fixture.ids['Bake bread']!;
  await waitForDeviceSync(page);
  await page.route('**/api/attachments**', (route) => route.abort('connectionrefused'));
  const id = await attach(page, taskId, 'private.png');
  expect(await kept(page, fixture.user.id)).toEqual({ uploads: [id], files: [id] });
  /** What is left of the account's database. */
  const databaseFiles = () =>
    page.evaluate(async (userId) => {
      const names: string[] = [];
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) if (name.includes(userId)) names.push(name);
      return names;
    }, fixture.user.id);
  expect(await databaseFiles()).not.toEqual([]);
  await page.evaluate(async () => {
    const { signOutCurrentAccount } = await import(/* @vite-ignore */ '/src/lib/accounts.ts');
    // Its worker answers nothing more, and keeps hold of the files. The next page finds them free.
    Worker.prototype.postMessage = () => {};
    void signOutCurrentAccount();
  });
  await expect(page).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByLabel('Email')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect.poll(() => kept(page, fixture.user.id)).toBeNull();
  await expect.poll(databaseFiles).toEqual([]);
});

test('a member’s shape has no files of other workspaces, and none that were removed', async ({
  page,
}) => {
  const fixture = await workspaceFixture(page);
  const outsider = await createAccount(page.request);
  const [first, second] = [randomUUID(), randomUUID()];
  for (const id of [first, second]) {
    const created = await page.request.post('/api/attachments', {
      headers: fixture.headers,
      data: {
        id,
        taskId: fixture.ids['Bake bread'],
        name: `${id}.txt`,
        mimeType: 'text/plain',
        size: 3,
      },
    });
    expect(created.status()).toBe(201);
  }
  await page.request.delete(`/api/attachments/${first}`, { headers: fixture.headers });
  await expect
    .poll(async () =>
      (await shapeRows(page.request, 'attachments', fixture.headers)).map(({ id }) => id),
    )
    .toEqual([second]);
  const [row] = await shapeRows(page.request, 'attachments', fixture.headers);
  expect(row).not.toHaveProperty('deleted_at');
  expect(await shapeRows(page.request, 'attachments', outsider.headers)).toEqual([]);
});

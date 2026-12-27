import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page, test } from './fixtures';
import {
  APP_LOAD_TIMEOUT,
  createAccount,
  shapeRows,
  signUp,
  waitForCachedProject,
  waitForCommentsSync,
  waitForQueuedWrites,
} from './helpers';
import { cutOffServer } from './server-connection';

const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];
async function fixture(page: Page) {
  const account = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', account.headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const statuses = ['backlog', 'active', 'done', 'cancelled'].map((category) => ({
    id: randomUUID(),
    name: category === 'active' ? 'Doing' : category,
    category,
    position: 'a0',
    isDefault: true,
  }));
  expect(
    (
      await page.request.post('/api/projects', {
        headers: account.headers,
        data: {
          id: projectId,
          workspaceId,
          name: 'History project',
          key: 'LOG',
          color: 'teal',
          icon: null,
          position: 'a0',
          statuses,
        },
      })
    ).status(),
  ).toBe(201);
  const createTask = async (id: string, title: string) => {
    expect(
      (
        await page.request.post('/api/tasks', {
          headers: account.headers,
          data: {
            id,
            projectId,
            title,
            statusId: statuses[0]!.id,
            priority: 3,
            parentId: null,
            position: 'a0',
            description: null,
            descriptionVersion: null,
          },
        })
      ).status(),
    ).toBe(201);
  };
  await createTask(taskId, 'Prepare the release');
  const path = `/w/${workspaceId}/p/${projectId}?view=board&task=${taskId}`;
  await page.goto(path);
  const pane = page.getByLabel('Task', { exact: true });
  const history = pane.getByRole('region', { name: 'Task history', exact: true });
  await expect(history).toContainText('Created in backlog', {
    timeout: APP_LOAD_TIMEOUT,
  });
  await waitForCommentsSync(page);
  const update = async (changes: Record<string, unknown>) => {
    const id = randomUUID();
    expect(
      (
        await page.request.patch(`/api/tasks/${taskId}`, {
          headers: account.headers,
          data: { changeId: id, changes },
        })
      ).ok(),
    ).toBe(true);
    return id;
  };
  const comment = async (text: string) => {
    const id = randomUUID();
    expect(
      (
        await page.request.post('/api/comments', {
          headers: account.headers,
          data: { id, taskId, body: body(text) },
        })
      ).status(),
    ).toBe(201);
    return id;
  };
  return {
    ...account,
    workspaceId,
    projectId,
    taskId,
    statuses,
    pane,
    history,
    path,
    update,
    comment,
    createTask,
  };
}
const editor = (page: Page) =>
  page
    .getByRole('region', { name: 'Comment editor', exact: true })
    .locator('.bn-editor[contenteditable="true"]');
async function compose(page: Page, text: string) {
  await page.getByRole('button', { name: 'Write a comment…', exact: true }).click();
  await expect(editor(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await editor(page).fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('comment drafts survive closing and reloading, and can be posted from the keyboard', async ({
  page,
}) => {
  const { pane, history, path } = await fixture(page);
  await history.getByRole('button', { name: 'Write a comment…' }).click();
  await editor(page).fill('An unfinished comment');
  await pane.getByRole('button', { name: 'Back to the board' }).click();
  await expect(pane).toHaveCount(0);

  await page.goto(path);
  await waitForCommentsSync(page);
  await history.getByRole('button', { name: 'Resume comment draft' }).click();
  await expect(editor(page)).toHaveText('An unfinished comment');
  await editor(page).press('ControlOrMeta+Enter');
  const comment = history.getByRole('article', { name: 'You commented' });
  await expect(comment).toContainText('An unfinished comment');
  await expect(comment.getByText('Pending sync')).toHaveCount(0);
  await expect(history.getByRole('button', { name: 'Write a comment…' })).toBeVisible();

  // An edit lives in its editor: cancelling it leaves the comment as it was.
  await comment.getByRole('button', { name: 'Edit comment' }).click();
  await editor(page).fill('An unfinished edit');
  await history.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(comment).toContainText('An unfinished comment');
  await expect(comment.getByRole('button', { name: 'Edit comment' })).toBeVisible();
});

test('history tells every field newest first, with comments under their own tab', async ({
  page,
}) => {
  const f = await fixture(page);
  await f.update({
    title: { before: 'Prepare the release', after: 'Ship the release' },
    priority: { before: 3, after: 1 },
  });
  await expect(f.history).toContainText(
    'Title Prepare the release to Ship the releasePriority Default to Critical',
  );
  await f.comment('Ready for the final checks.');
  await expect(f.history).toContainText('Ready for the final checks.');
  await f.update({ statusId: { before: f.statuses[0]!.id, after: f.statuses[1]!.id } });
  await expect(f.history).toContainText('Status backlog to Doing');
  const version = randomUUID();
  await f.update({
    description: { before: null, after: { version, document: body('Private description text') } },
  });
  await expect(f.history).toContainText('Description edited');
  await expect(f.history).not.toContainText('Private description text');
  const parentId = randomUUID();
  await f.createTask(parentId, 'Parent');
  await f.update({ parentId: { before: null, after: parentId } });
  await expect(f.history).toContainText('Made a subtask of LOG-2');
  await f.update({ parentId: { before: parentId, after: null } });
  await expect(f.history).toContainText('Promoted from a subtask of LOG-2');
  const tagId = randomUUID();
  expect(
    (
      await page.request.post('/api/tags', {
        headers: f.headers,
        data: {
          id: tagId,
          projectId: f.projectId,
          name: 'Release',
          parentId: null,
          color: 'amber',
          icon: null,
        },
      })
    ).status(),
  ).toBe(201);
  await f.update({
    primaryTagId: { before: null, after: tagId },
    secondaryTags: [{ tagId, present: true }],
  });
  await expect(f.history).toContainText('Primary tag ReleaseTags +added Release');
  await f.update({
    primaryTagId: { before: tagId, after: null },
    secondaryTags: [{ tagId, present: false }],
  });
  await expect(f.history).toContainText('Primary tag Release to NoneTags −removed Release');
  await f.update({ trashed: { before: false, after: true } });
  await expect(f.history).toContainText('Moved to trash');
  await f.update({ trashed: { before: true, after: false } });
  await expect(f.history).toContainText('Restored from trash');
  // Comments open first; the history sits under under its own tab, newest first.
  const comments = f.history.getByRole('tabpanel', { name: /^Comments/ });
  await expect(comments.getByRole('article', { name: 'You commented' })).toContainText(
    'Ready for the final checks.',
  );
  await f.history.getByRole('tab', { name: 'History' }).click();
  const history = f.history.getByRole('tabpanel', { name: 'History' });
  await expect(history).not.toContainText('Ready for the final checks.');
  const rows = await history.locator('ol > li').allTextContents();
  expect(rows[0]).toContain('Restored from trash');
  expect(rows[1]).toContain('Moved to trash');
  expect(rows.at(-2)).toContain('Title Prepare the release');
  expect(rows.at(-1)).toContain('Created in backlog');
  // A change that syncs in while the list is open takes the top.
  await f.update({ size: { before: null, after: 3 } });
  const arrived = history.locator('ol > li').first();
  await expect(arrived).toContainText('Size M');
  // Clipped only while its room opens.
  await expect(arrived).not.toHaveCSS('overflow-y', 'clip');
});

test('a change made through a token or GitHub carries a mark that names it', async ({
  page,
  isMobile,
}) => {
  const f = await fixture(page);
  const own = await f.update({ priority: { before: 3, after: 1 } });
  const agent = await f.update({ size: { before: null, after: 3 } });
  const github = await f.update({
    statusId: { before: f.statuses[0]!.id, after: f.statuses[2]!.id },
  });
  // As the MCP server and the GitHub integration write them, in this worktree's database only.
  const attribute = (id: string, fields: string) =>
    execFileSync('./scripts/dev.sh', [
      'psql',
      '-c',
      `UPDATE task_activity SET ${fields} WHERE id = '${id}'`,
    ]);
  attribute(agent, `via_token_name = 'Release agent'`);
  attribute(github, `via_token_name = 'GitHub', user_id = NULL`);
  await f.history.getByRole('tab', { name: 'History' }).click();
  const row = (id: string) => f.history.locator(`[id="history-${id}"]`);
  const token = row(agent).getByRole('button', { name: 'Via Release agent' });
  await expect(token).toBeVisible();
  await expect(row(github).getByRole('button', { name: 'Via GitHub' })).toBeVisible();
  await expect(row(github).locator('[data-history-node="status"]')).toBeVisible();
  await expect(row(github)).not.toContainText('member');
  await expect(row(own).getByRole('button')).toHaveCount(0);
  await expect(row(agent)).not.toContainText('Release agent');
  if (isMobile) {
    // A finger gets no tooltip, so a tap spells the name out under the change, and back.
    await token.tap();
    await expect(row(agent).getByText('Via Release agent')).toBeVisible();
    await token.tap();
    await expect(row(agent).getByText('Via Release agent')).toHaveCount(0);
  } else {
    // Turning to the tab scrolls the panel into view, which would carry the row off the pointer.
    await expect(f.history.locator('[data-collapse]')).toHaveAttribute('data-collapse', 'open');
    await token.hover();
    await expect(page.getByRole('tooltip')).toContainText('Via Release agent');
  }
});

test('comments add, edit and delete; another workspace member has no editing controls', async ({
  page,
}) => {
  const f = await fixture(page);
  await compose(page, 'My first comment');
  const own = f.history.getByRole('article', { name: 'You commented' });
  await expect(own).not.toContainText('Pending sync');
  await own.getByRole('button', { name: 'Edit comment', exact: true }).click();
  await editor(page).fill('My revised comment');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(own).toContainText('My revised comment');
  await expect(own).toContainText('Edited');
  const member = await createAccount(page.request);
  // Sharing has no UI yet. Add a real membership in this worktree's database only.
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  execFileSync('./scripts/dev.sh', [
    'psql',
    '-c',
    `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (${literal(f.workspaceId)}, ${literal(member.user.id)}, 'member')`,
  ]);
  expect(
    (
      await page.request.post('/api/comments', {
        headers: member.headers,
        data: { id: randomUUID(), taskId: f.taskId, body: body('A second member’s comment') },
      })
    ).status(),
  ).toBe(201);
  const other = f.history.getByRole('article', { name: 'Another member commented' });
  await expect(other).toContainText('A second member’s comment');
  // Anyone may react to it; only its author edits or deletes it.
  await expect(other.getByRole('button', { name: /comment/ })).toHaveCount(0);
  await expect(other.locator('[contenteditable="true"]')).toHaveCount(0);
  await own.getByRole('button', { name: 'Delete comment', exact: true }).click();
  await own.getByRole('button', { name: 'Keep comment', exact: true }).click();
  await expect(own).toBeVisible();
  await own.getByRole('button', { name: 'Delete comment', exact: true }).click();
  await own.getByRole('button', { name: 'Delete comment', exact: true }).click();
  await expect(own).toHaveCount(0);
});

test('a right click on a long comment offers its actions where it is read', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'A finger always sees the actions, and holds to select text');
  await page.setViewportSize({ width: 1280, height: 720 });
  const f = await fixture(page);
  const id = randomUUID();
  const lines = Array.from({ length: 30 }, (_, index) => `Line ${index + 1} of a long comment.`);
  expect(
    (
      await page.request.post('/api/comments', {
        headers: f.headers,
        data: {
          id,
          taskId: f.taskId,
          body: lines.map((text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })),
        },
      })
    ).status(),
  ).toBe(201);
  const card = f.history.locator(`[id="history-${id}"]`).getByRole('article');
  const line = card.getByText('Line 28 of a long comment.', { exact: true });
  // The comment's preview gives way to its editor in its turn (THR-284); act on the editor.
  await expect(card.locator('.comment-body .bn-editor')).toBeAttached({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(line).toBeAttached({ timeout: APP_LOAD_TIMEOUT });
  // Read down to near its end, its header's actions scrolled away above.
  await line.scrollIntoViewIfNeeded();
  await expect(card.getByRole('button', { name: 'Reply', exact: true })).not.toBeInViewport();

  const menu = page.getByRole('menu', { name: 'Comment actions' });
  await line.click({ button: 'right' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem')).toHaveText([
    'Reply',
    'Add reaction',
    'Edit comment',
    'Delete comment',
  ]);
  await menu.getByRole('menuitem', { name: 'Add reaction' }).click();
  await expect(page.getByRole('dialog', { name: 'Add reaction' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Add reaction' })).toHaveCount(0);

  await line.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Reply' }).click();
  await expect(editor(page)).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await expect(f.history.locator('[data-reply-banner]')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();

  // Text selected in it keeps the browser's own menu, to copy it.
  await line.scrollIntoViewIfNeeded();
  await line.click({ clickCount: 3 });
  await line.click({ button: 'right' });
  await expect(menu).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => window.getSelection()?.removeAllRanges());

  await line.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Edit comment' }).click();
  await expect(card.getByRole('region', { name: 'Comment editor' })).toBeVisible();
});

test('offline comments survive reload, sync in server order, and refused changes have a quiet exact-entry notice on both devices', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const f = await fixture(page);
  const editId = await f.comment('Edit offline');
  const deleteId = await f.comment('Delete offline');
  await expect(f.history).toContainText('Delete offline', { timeout: APP_LOAD_TIMEOUT });
  await waitForCachedProject(
    page,
    f.projectId,
    f.statuses.map((row) => row.id),
  );
  const context = await browser.newContext({ storageState: await page.context().storageState() });
  try {
    const otherPage = await context.newPage();
    await otherPage.goto(f.path);
    await waitForCommentsSync(otherPage);
    await expect(otherPage.getByRole('region', { name: 'Task history' })).toContainText(
      'Delete offline',
      { timeout: APP_LOAD_TIMEOUT },
    );
    const server = await cutOffServer(page);
    await compose(page, 'Written offline');
    const pending = f.history.getByRole('article').filter({ hasText: 'Written offline' });
    await expect(pending).toContainText('Pending sync');
    await pending.getByRole('button', { name: 'Edit comment', exact: true }).click();
    await editor(page).fill('Written and edited offline');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const old = f.history.getByRole('article').filter({ hasText: 'Edit offline' });
    await old.getByRole('button', { name: 'Edit comment', exact: true }).click();
    await editor(page).fill('Existing comment edited offline');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    const deleted = f.history.getByRole('article').filter({ hasText: 'Delete offline' });
    await deleted.getByRole('button', { name: 'Delete comment', exact: true }).click();
    await deleted.getByRole('button', { name: 'Delete comment', exact: true }).click();
    await compose(page, 'Discard before sync');
    const discarded = f.history.getByRole('article').filter({ hasText: 'Discard before sync' });
    await discarded.getByRole('button', { name: 'Delete comment', exact: true }).click();
    await discarded.getByRole('button', { name: 'Delete comment', exact: true }).click();
    const title = f.pane.getByRole('textbox', { name: 'Task title' });
    await title.fill('Offline title');
    await title.press('Enter');
    await waitForQueuedWrites(page);
    await f.update({ title: { before: 'Prepare the release', after: 'Server title' } });
    await page.reload();
    await expect(f.history).toContainText('Written and edited offline', {
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(title).toHaveValue('Offline title');
    await expect(f.history).toContainText('Pending sync');
    await expect(f.history).not.toContainText('Delete offline');
    await server.up();
    await expect(f.history).toContainText(
      'Title Not applied Offline titleKept Server title · changed before this synced',
      { timeout: 60_000 },
    );
    await expect(f.history).not.toContainText('Pending sync');
    const notice = page.getByRole('complementary', { name: 'Unapplied changes' });
    await notice.getByRole('button', { name: 'Review in history' }).click();
    const focused = f.history.locator('li:focus');
    await expect(focused).toContainText('Title Not applied');
    await expect(otherPage.getByRole('complementary', { name: 'Unapplied changes' })).toBeVisible();
    await notice.getByRole('button', { name: 'Dismiss notice' }).click();
    await page.reload();
    await expect(f.history).toContainText('Title Not applied', { timeout: APP_LOAD_TIMEOUT });
    await expect(notice).toHaveCount(0);
    await expect(otherPage.getByRole('complementary', { name: 'Unapplied changes' })).toBeVisible();
    await f.update({ title: { before: 'Prepare the release', after: 'Another refused title' } });
    await expect(notice).toHaveCount(1);
    await expect(f.history).toContainText('Another refused title');
    const rows = (await shapeRows(page.request, 'comments', f.headers)).filter(
      (row) => row.task_id === f.taskId,
    );
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.id === deleteId)).toBe(false);
    expect(rows.find((row) => row.id === editId)?.body).toContain(
      'Existing comment edited offline',
    );
    expect(rows.every((row) => row.created_at !== null)).toBe(true);
  } finally {
    await context.close();
  }
});

test('refused descriptions recover through the existing controls on a device without a local draft', async ({
  page,
}) => {
  const f = await fixture(page);
  const version = randomUUID();
  await f.update({
    description: { before: null, after: { version, document: body('Current description') } },
  });
  await f.update({
    description: {
      before: null,
      after: { version: randomUUID(), document: body('Recover this description') },
    },
  });
  await expect(f.history).toContainText('Description Not applied');
  await expect(f.history).not.toContainText('Recover this description');
  await f.history.getByRole('tab', { name: 'History' }).click();
  await f.history.getByRole('button', { name: 'Recover description' }).click();
  const description = f.pane.getByRole('region', { name: 'Description', exact: true });
  await expect(description).toContainText('Your description was not applied.');
  await expect(description.locator('[contenteditable="true"]')).toContainText(
    'Recover this description',
  );
  await description.getByRole('button', { name: 'Review latest description' }).click();
  await expect(description).toContainText('Current description');
  await description.getByRole('button', { name: 'Use latest description' }).click();
  await expect(description).not.toContainText('Recover this description');
  await f.update({ priority: { before: 3, after: 2 } });
  await expect(f.history).toContainText('Priority Default to High');
  await expect(description).not.toContainText('Recover this description');
  await description.locator('[contenteditable="true"]').fill('My current draft');
  await f.history.getByRole('button', { name: 'Recover description' }).click();
  await expect(description).toContainText('Your current draft is kept.');
  await expect(description.locator('[contenteditable="true"]')).toContainText('My current draft');
});

test('comment composition stays clear of the phone keyboard and dock in both themes', async ({
  page,
  isMobile,
  browserName,
}, testInfo) => {
  if (browserName === 'firefox') await page.setViewportSize({ width: 412, height: 915 });
  const phone = isMobile || browserName === 'firefox';
  const f = await fixture(page);
  await f.history.getByRole('button', { name: 'Write a comment…' }).click();
  await expect(editor(page)).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await page.evaluate(() => document.documentElement.style.setProperty('--keyboard', '300px'));
  await editor(page).fill('Comment line 1');
  for (let line = 2; line <= 24; line++) {
    await editor(page).press('Enter');
    await page.keyboard.insertText(`Comment line ${line}`);
  }
  await editor(page).press('Control+End');
  await expect
    .poll(() =>
      page.evaluate(() => {
        const selection = getSelection();
        if (!selection?.rangeCount) return false;
        const node = selection.focusNode;
        const element = node instanceof Element ? node : node?.parentElement;
        const caret = element?.closest('[data-content-type]')?.getBoundingClientRect();
        const dock = document.querySelector('[data-task-drawer]')?.getBoundingClientRect();
        return !!caret && !!dock && caret.bottom > 0 && caret.bottom <= dock.top;
      }),
    )
    .toBe(true);
  const post = page.getByRole('button', { name: 'Send', exact: true });
  if (phone) {
    await expect
      .poll(async () => {
        const button = (await post.boundingBox())!;
        const dock = (await page.locator('[data-task-drawer]').boundingBox())!;
        return button.y >= 0 && button.y + button.height <= dock.y;
      })
      .toBe(true);
  }
  await post.scrollIntoViewIfNeeded();
  if (phone)
    expect((await post.boundingBox())!.y + (await post.boundingBox())!.height).toBeLessThan(
      page.viewportSize()!.height - 300,
    );
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    const path = testInfo.outputPath(`history-keyboard-${colorScheme}.png`);
    await page.screenshot({ path });
    await testInfo.attach(colorScheme, { path, contentType: 'image/png' });
  }
  await post.click();
  await expect(f.history).toContainText('Comment line 24');
});

type Sample = { height: number; opacity: number; tabs: number; scrollTop: number };
type Sampling = { samples: Sample[]; nextFrame: () => Promise<void>; stopSampling: () => void };
/**
 * Records the timeline's layout as each frame paints it, while `act` runs. A sample taken in
 * the sampler's own animation frame callback could run before motion's in that frame and
 * catch a value it is about to replace: a reveal's scroll that the browser's scroll anchoring
 * moved partway on the click, before the reveal's first step takes it on (THR-274). Resize
 * observers are told after every animation frame callback and layout, just before the paint,
 * so a probe resized each frame samples what that frame shows.
 *
 * The first sample shows the timeline before `act`, and the last one shows what `act` ended on.
 * Reading the layout between two frames can already move the pane: the browser's scroll
 * anchoring does so before the frame that paints it. `act` can therefore see the pane in a place
 * no frame has shown yet, so sampling goes on until one has.
 */
async function sampleFrames(page: Page, act: () => Promise<void>) {
  await page.evaluate(async () => {
    const samples: Sample[] = [];
    const waiting: (() => void)[] = [];
    const nextFrame = () => new Promise<void>((resolve) => waiting.push(resolve));
    const probe = document.createElement('div');
    probe.style.cssText = 'position: fixed; height: 0; visibility: hidden; pointer-events: none';
    document.body.append(probe);
    const observer = new ResizeObserver(() => {
      const box = document.querySelector<HTMLElement>('[data-task-timeline] [data-collapse]');
      const tabs = document.querySelector('[data-task-timeline] [role="tablist"]');
      const scroller = tabs?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
      if (box && tabs)
        samples.push({
          height: box.hidden ? 0 : box.getBoundingClientRect().height,
          opacity: Number(getComputedStyle(box.firstElementChild!).opacity),
          tabs: tabs.getBoundingClientRect().top,
          scrollTop: scroller?.scrollTop ?? 0,
        });
      for (const resolve of waiting.splice(0)) resolve();
    });
    let wide = false;
    let request = 0;
    const tick = () => {
      wide = !wide;
      probe.style.width = wide ? '1px' : '0px';
      request = requestAnimationFrame(tick);
    };
    observer.observe(probe);
    tick();
    (window as unknown as { sampling: Sampling }).sampling = {
      samples,
      nextFrame,
      stopSampling: () => {
        cancelAnimationFrame(request);
        observer.disconnect();
        probe.remove();
      },
    };
    await nextFrame();
  });
  await act();
  return page.evaluate(async () => {
    const { samples, nextFrame, stopSampling } = (window as unknown as { sampling: Sampling })
      .sampling;
    await nextFrame();
    stopSampling();
    return samples;
  });
}

test('comments and history hide together, ease in and out, and stay hidden on this device', async ({
  page,
}) => {
  const f = await fixture(page);
  await f.comment('A comment to keep in view');
  await expect(f.history).toContainText('A comment to keep in view');
  const timeline = f.history.locator('[data-collapse]');
  const commentsTab = f.history.getByRole('tab', { name: /^Comments/ });
  const historyTab = f.history.getByRole('tab', { name: 'History' });
  await expect(commentsTab).toHaveAttribute('aria-expanded', 'true');
  // A comment being written survives hiding both panels.
  await f.history.getByRole('button', { name: 'Write a comment…' }).click();
  await editor(page).fill('Still writing');
  // Opening the composer scrolls it clear of the pane's foot. From the top, folding the panels
  // cannot clamp the pane's scroll, so any movement would be the timeline's own.
  await f.history.evaluate((element) => {
    const area = element.closest('[data-slot="scroll-area-viewport"]');
    if (area) area.scrollTop = 0;
  });

  const closing = await sampleFrames(page, async () => {
    await commentsTab.click();
    await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  });
  await expect(f.history.getByRole('tabpanel')).toHaveCount(0);
  await expect(commentsTab).toHaveAttribute('aria-selected', 'false');
  await expect(historyTab).toHaveAttribute('aria-selected', 'false');
  const full = closing[0]!.height;
  expect(full).toBeGreaterThan(40);
  // The content fades before the height closes, which never grows back on the way.
  const shrinking = closing.find((sample) => sample.height < full * 0.9)!;
  expect(shrinking.opacity).toBeLessThan(0.5);
  expect(closing.some((s) => s.height > 1 && s.height < full - 1)).toBe(true);
  for (let i = 1; i < closing.length; i++)
    expect(closing[i]!.height).toBeLessThanOrEqual(closing[i - 1]!.height + 0.5);
  // The tabs and the pane's scroll position stay where they were.
  for (const sample of closing) {
    expect(Math.abs(sample.tabs - closing[0]!.tabs)).toBeLessThan(1);
    expect(sample.scrollTop).toBe(closing[0]!.scrollTop);
  }

  const opening = await sampleFrames(page, async () => {
    await commentsTab.click();
    await expect(timeline).toHaveAttribute('data-collapse', 'open');
  });
  const opened = opening.at(-1)!;
  expect(opened.height).toBeGreaterThan(40);
  expect(opened.opacity).toBe(1);
  expect(opening.some((s) => s.height > 1 && s.height < opened.height - 1)).toBe(true);
  // Content arriving settles in, behind the room opening for it.
  const firstOpen = opening.find((sample) => sample.height > 1)!;
  expect(firstOpen.opacity).toBeLessThan(0.5);
  for (let i = 1; i < opening.length; i++)
    expect(opening[i]!.height).toBeGreaterThanOrEqual(opening[i - 1]!.height - 0.5);
  await expect(editor(page)).toHaveText('Still writing');

  // The choice is kept on this device.
  await commentsTab.click();
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  await page.reload();
  await expect(historyTab).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  await expect(commentsTab).toHaveAttribute('tabindex', '0');
  await commentsTab.click();
  await expect(f.history.getByRole('button', { name: 'Resume comment draft' })).toBeVisible();

  // Rapid changes take over mid-way and end where the last one asked.
  await commentsTab.click();
  await historyTab.click();
  await historyTab.click();
  await commentsTab.click();
  await expect(timeline).toHaveAttribute('data-collapse', 'open');
  await expect(f.history.getByRole('tabpanel', { name: /^Comments/ })).toBeVisible();
});

test("switching panels springs to the new panel's height", async ({ page }) => {
  const f = await fixture(page);
  for (const line of ['First of several', 'Second of several', 'Third of several'])
    await f.comment(line);
  await expect(f.history).toContainText('Third of several');
  const timeline = f.history.locator('[data-collapse]');
  const commentsTab = f.history.getByRole('tab', { name: /^Comments/ });
  const historyTab = f.history.getByRole('tab', { name: 'History' });
  // From the bottom of the pane, where a sudden change of height would jump the page.
  await f.history.getByRole('button', { name: 'Write a comment…' }).scrollIntoViewIfNeeded();

  for (const [tab, panel] of [
    [historyTab, 'History'],
    [commentsTab, /^Comments/],
  ] as const) {
    const switching = await sampleFrames(page, async () => {
      await tab.click();
      await expect(f.history.getByRole('tabpanel', { name: panel })).toBeVisible();
      await expect(timeline).toHaveAttribute('data-collapse', 'open');
    });
    const from = switching[0]!.height;
    const to = switching.at(-1)!.height;
    expect(Math.abs(to - from)).toBeGreaterThan(20);
    // It passes through the heights between, one way, and the content stays shown.
    expect(
      switching.some((s) => Math.min(from, to) + 2 < s.height && s.height < Math.max(from, to) - 2),
    ).toBe(true);
    for (let i = 1; i < switching.length; i++) {
      const step = switching[i]!.height - switching[i - 1]!.height;
      expect(to > from ? step >= -0.5 : step <= 0.5).toBe(true);
      expect(Math.abs(switching[i]!.scrollTop - switching[i - 1]!.scrollTop)).toBeLessThan(
        Math.abs(to - from) * 0.6,
      );
    }
    expect(switching.every((s) => s.opacity === 1)).toBe(true);
  }
});

test('a sideways swipe turns between comments and history on a phone', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Swiping between panels is a touch gesture.');
  const f = await fixture(page);
  await f.comment('Swipe past me');
  await expect(f.history).toContainText('Swipe past me');
  const commentsTab = f.history.getByRole('tab', { name: /^Comments/ });
  const historyTab = f.history.getByRole('tab', { name: 'History' });
  const comments = f.history.getByRole('tabpanel', { name: /^Comments/ });
  const historyPanel = f.history.getByRole('tabpanel', { name: 'History' });
  const pill = f.history.locator('[data-tab-indicator]');
  await comments.scrollIntoViewIfNeeded();
  const session = await page.context().newCDPSession(page);
  const touch = (type: string, x = 0, y = 0, timestamp?: number) =>
    session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' || type === 'touchCancel' ? [] : [{ x, y }],
      timestamp,
    });
  // Drags from one share of the timeline's width to another, a frame at a time. Each touch
  // carries the time it is meant for: a flick is judged by its speed, and the time a round trip
  // to the browser takes on a busy machine would otherwise slow it below a flick's.
  const swipe = async (
    from: number,
    to: number,
    { lift = true, frames = 12, gap = 16, dy = 0, on = comments } = {},
  ) => {
    const area = (await f.history.boundingBox())!;
    const box = (await on.boundingBox())!;
    const y = box.y + Math.min(box.height / 2, 40);
    const start = Date.now() / 1000;
    const at = (frame: number) => start + (frame * gap) / 1000;
    await touch('touchStart', area.x + area.width * from, y, at(0));
    for (let frame = 1; frame <= frames; frame++) {
      await touch(
        'touchMove',
        area.x + area.width * (from + ((to - from) * frame) / frames),
        y + (dy * frame) / frames,
        at(frame),
      );
      await page.waitForTimeout(gap);
    }
    if (lift) await touch('touchEnd', 0, 0, at(frames + 1));
  };
  const shift = (locator: Locator) =>
    locator.evaluate((element) => new DOMMatrix(getComputedStyle(element).transform).m41);
  const pillAt = await shift(pill);

  // Mid-swipe the panel follows the finger and the indicator heads for History.
  await swipe(0.8, 0.45, {
    lift: false,
    on: f.history.getByRole('button', { name: 'Write a comment…' }),
  });
  const panel = comments.locator('..');
  expect(await shift(panel)).toBeLessThan(-60);
  expect(await shift(pill)).toBeGreaterThan(pillAt + 20);
  // Drifting up at the bottom of the pane does not start pulling the task away.
  const button = (await f.history.getByRole('button', { name: 'Write a comment…' }).boundingBox())!;
  for (let step = 1; step <= 6; step++)
    await touch('touchMove', button.x + button.width * 0.45 - step * 20, button.y - step * 10);
  await touch('touchEnd');
  await expect(f.pane).toBeVisible();
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
  await expect(historyPanel).toBeVisible();
  await expect.poll(() => shift(historyPanel.locator('..'))).toBe(0);
  // The swipe began on the comment button, which it did not press.
  await expect(f.history.getByRole('button', { name: 'Resume comment draft' })).toHaveCount(0);
  await expect(f.history.locator('button', { hasText: 'Write a comment…' })).toHaveCount(1);

  // A short, slow drag springs back; swiping left again reaches Links, and nothing lies past it.
  await swipe(0.3, 0.45, { frames: 30, on: historyPanel });
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
  const linksTab = f.history.getByRole('tab', { name: /^Links/ });
  const linksPanel = f.history.getByRole('tabpanel', { name: /^Links/ });
  await swipe(0.8, 0.1, { on: historyPanel });
  await expect(linksTab).toHaveAttribute('aria-selected', 'true');
  await expect(linksPanel).toBeVisible();
  await swipe(0.8, 0.1, { on: linksPanel });
  await expect(linksTab).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => shift(linksPanel.locator('..'))).toBe(0);
  await expect
    .poll(async () => (await pill.boundingBox())!.x - (await linksTab.boundingBox())!.x)
    .toBeCloseTo(0, 0);

  // Quick flicks go back through History to Comments.
  await swipe(0.3, 0.55, { frames: 4, gap: 8, on: linksPanel });
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
  await expect(historyPanel).toBeVisible();
  await expect.poll(() => shift(historyPanel.locator('..'))).toBe(0);
  await swipe(0.3, 0.55, { frames: 4, gap: 8, on: historyPanel });
  await expect(commentsTab).toHaveAttribute('aria-selected', 'true');
  await expect(comments).toBeVisible();

  // Moving mostly down the pane is a scroll, not a swipe. (From the middle of its scroll: at
  // either end, the pull closes the task.)
  await f.history.evaluate((element) => {
    const scroller = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) / 2;
  });
  await swipe(0.6, 0.5, { dy: 40, on: f.history.getByRole('tablist') });
  await expect(f.pane).toBeVisible();
  await expect(commentsTab).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => shift(comments.locator('..'))).toBe(0);
  await session.detach();
});

test('the keyboard opens and hides panels, and a history entry opens hidden panels', async ({
  page,
}) => {
  const f = await fixture(page);
  const timeline = f.history.locator('[data-collapse]');
  const commentsTab = f.history.getByRole('tab', { name: /^Comments/ });
  const historyTab = f.history.getByRole('tab', { name: 'History' });
  await commentsTab.focus();
  await page.keyboard.press('Enter');
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  await expect(commentsTab).toBeFocused();
  // Arrows move between hidden tabs without opening one; Space opens it.
  await page.keyboard.press('ArrowRight');
  await expect(historyTab).toBeFocused();
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  await page.keyboard.press('Space');
  await expect(f.history.getByRole('tabpanel', { name: 'History' })).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  await expect(f.history.getByRole('tabpanel', { name: /^Comments/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');

  // A refused change's notice jumps to its entry even with both panels hidden.
  const entry = await f.history.locator('li[id^="history-"]').first().getAttribute('id');
  await page.evaluate(async (id) => {
    const { focusHistory } = await import('/src/components/TaskDetails/TaskTimeline.tsx');
    focusHistory(id.replace('history-', ''));
  }, entry!);
  await expect(historyTab).toHaveAttribute('aria-selected', 'true');
  await expect(f.history.locator(`[id="${entry}"]`)).toBeFocused();
  await expect(timeline).toHaveAttribute('data-collapse', 'open');
});

test('hiding panels is instant with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const f = await fixture(page);
  const commentsTab = f.history.getByRole('tab', { name: /^Comments/ });
  const timeline = f.history.locator('[data-collapse]');
  const closing = await sampleFrames(page, async () => {
    await commentsTab.click();
    await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  });
  const full = closing[0]!.height;
  expect(closing.every((s) => s.height === 0 || s.height === full)).toBe(true);
  const opening = await sampleFrames(page, async () => {
    await commentsTab.click();
    await expect(timeline).toHaveAttribute('data-collapse', 'open');
  });
  expect(opening.every((s) => s.height === 0 || s.height === full)).toBe(true);
  expect(opening.every((s) => s.opacity === 0 || s.opacity === 1)).toBe(true);
  const switching = await sampleFrames(page, async () => {
    await f.history.getByRole('tab', { name: 'History' }).click();
    await expect(f.history.getByRole('tabpanel', { name: 'History' })).toBeVisible();
  });
  const to = switching.at(-1)!.height;
  expect(switching.every((s) => s.height === full || s.height === to)).toBe(true);
});

/** The task's scroller, and where its tabs and the open panel sit in its view. */
async function revealState(history: Locator) {
  return history.evaluate((element) => {
    const scroller = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const view = scroller.getBoundingClientRect();
    const style = getComputedStyle(scroller);
    const tabs = element.querySelector('[role="tablist"]')!.getBoundingClientRect();
    const panel = element.querySelector('[role="tabpanel"]:not([hidden])')?.getBoundingClientRect();
    return {
      scrollTop: scroller.scrollTop,
      end: scroller.scrollHeight - scroller.clientHeight,
      tabsTop: tabs.top - view.top,
      tabsBottom: tabs.bottom - view.top,
      panelBottom: panel ? panel.bottom - view.top : null,
      height: scroller.clientHeight,
      above: Math.max(Number.parseFloat(style.scrollPaddingTop) || 0, 16),
      below: Number.parseFloat(style.scrollPaddingBottom) || 0,
    };
  });
}

/** Waits for the pane's scroll to come to rest. */
async function scrollSettled(history: Locator) {
  let last = -1;
  await expect
    .poll(async () => {
      const { scrollTop } = await revealState(history);
      const still = Math.abs(scrollTop - last) < 0.5;
      last = scrollTop;
      return still;
    })
    .toBe(true);
  return revealState(history);
}

async function longDescription(f: Awaited<ReturnType<typeof fixture>>) {
  const document = Array.from({ length: 40 }, (_, index) => ({
    type: 'paragraph',
    content: [{ type: 'text', text: `Background paragraph ${index + 1} for the release.` }],
  }));
  await f.update({ description: { before: null, after: { version: randomUUID(), document } } });
  await expect(f.pane).toContainText('Background paragraph 40', { timeout: APP_LOAD_TIMEOUT });
}

/** Hides the panels and scrolls the pane to its end, so the tabs sit at its foot. */
async function tabsAtFoot(f: Awaited<ReturnType<typeof fixture>>) {
  const timeline = f.history.locator('[data-collapse]');
  // Pressing the selected tab hides the panels.
  await f.history.getByRole('tab', { selected: true }).click();
  await expect(timeline).toHaveAttribute('data-collapse', 'closed');
  await f.history.evaluate((element) => {
    const scroller = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    scroller.scrollTop = scroller.scrollHeight;
  });
  const before = await scrollSettled(f.history);
  expect(before.scrollTop).toBeGreaterThan(100);
  return before;
}

test('opening a short panel scrolls the pane to its end', async ({ page }) => {
  const f = await fixture(page);
  await longDescription(f);
  const before = await tabsAtFoot(f);
  const opening = await sampleFrames(page, async () => {
    await f.history.getByRole('tab', { name: 'History' }).click();
    await expect(f.history.getByRole('tabpanel', { name: 'History' })).toBeVisible();
    await expect(f.history.locator('[data-collapse]')).toHaveAttribute('data-collapse', 'open');
  });
  const after = await scrollSettled(f.history);
  expect(after.scrollTop).toBeGreaterThan(before.scrollTop + 20);
  // The scroll keeps step with the panel opening rather than waiting for it, and never
  // turns back on the way.
  const full = opening.at(-1)!.height;
  const midway = opening.filter((s) => s.height > full * 0.3 && s.height < full * 0.7);
  expect(midway.length).toBeGreaterThan(0);
  for (const sample of midway) {
    const share = (sample.scrollTop - before.scrollTop) / (after.scrollTop - before.scrollTop);
    expect(Math.abs(share - sample.height / full)).toBeLessThan(0.25);
  }
  for (let i = 1; i < opening.length; i++)
    expect(opening[i]!.scrollTop).toBeGreaterThanOrEqual(opening[i - 1]!.scrollTop - 0.5);
  // It lands with the panel: once the panel's height holds still, so does the scroll, with no
  // catching up afterwards.
  for (let i = 1; i < opening.length; i++) {
    if (Math.abs(opening[i]!.height - opening[i - 1]!.height) >= 0.5) continue;
    expect(Math.abs(opening[i]!.scrollTop - opening[i - 1]!.scrollTop)).toBeLessThan(1.5);
  }

  expect(Math.abs(after.scrollTop - after.end)).toBeLessThan(2);
  // The tabs stay in view, clear of anything floating over the top.
  expect(after.tabsTop).toBeGreaterThanOrEqual(after.above - 1);
  expect(after.panelBottom!).toBeLessThanOrEqual(after.height - after.below + 1);

  // The Links tab, where links are tabbed, reveals its panel the same way.
  const linksTab = f.history.getByRole('tab', { name: /^Links/ });
  if (await linksTab.isVisible()) {
    const atFoot = await tabsAtFoot(f);
    await linksTab.click();
    await expect(f.history.getByRole('tabpanel', { name: /^Links/ })).toBeVisible();
    await expect
      .poll(async () => {
        const state = await revealState(f.history);
        return state.scrollTop > atFoot.scrollTop + 20 && Math.abs(state.scrollTop - state.end) < 2;
      })
      .toBe(true);
  }
});

test('opening a tall panel scrolls until its tabs reach the top of the pane', async ({ page }) => {
  const f = await fixture(page);
  for (let index = 1; index <= 24; index++) await f.comment(`Comment number ${index}`);
  await expect(f.history).toContainText('Comment number 24');
  await longDescription(f);
  await tabsAtFoot(f);
  await f.history.getByRole('tab', { name: /^Comments/ }).click();
  await expect(f.history.getByRole('tabpanel', { name: /^Comments/ })).toBeVisible();
  await expect
    .poll(async () => {
      const state = await revealState(f.history);
      return Math.abs(state.tabsTop - state.above) < 2;
    })
    .toBe(true);
  const after = await scrollSettled(f.history);
  expect(Math.abs(after.tabsTop - after.above)).toBeLessThan(2);
  expect(after.scrollTop).toBeLessThan(after.end - 50);
  // On a phone the tabs sit below the floating Back and trash toolbars, and can be pressed.
  await f.history.getByRole('tab', { name: 'History' }).click({ trial: true });
});

test('a panel already in view does not scroll the pane', async ({ page }) => {
  const f = await fixture(page);
  await expect(f.history.getByRole('tabpanel', { name: /^Comments/ })).toBeVisible();
  const start = await revealState(f.history);
  test.skip(
    start.panelBottom! + 120 > start.height - start.below,
    'The pane is too short to show both panels whole.',
  );
  await f.history.getByRole('tab', { name: 'History' }).click();
  await expect(f.history.getByRole('tabpanel', { name: 'History' })).toBeVisible();
  await expect(f.history.locator('[data-collapse]')).toHaveAttribute('data-collapse', 'open');
  const after = await scrollSettled(f.history);
  expect(after.scrollTop).toBe(start.scrollTop);
});

test('with reduced motion a panel is revealed without scrolling through', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const f = await fixture(page);
  await longDescription(f);
  await tabsAtFoot(f);
  const before = await revealState(f.history);
  const jumping = await sampleFrames(page, async () => {
    await f.history.getByRole('tab', { name: /^Comments/ }).click();
    // The pane starts at its end, so wait for the end to have moved with the panel.
    await expect(f.history.getByRole('tabpanel', { name: /^Comments/ })).toBeVisible();
    await expect
      .poll(async () => {
        const state = await revealState(f.history);
        return state.scrollTop > before.scrollTop + 20 && Math.abs(state.scrollTop - state.end) < 2;
      })
      .toBe(true);
  });
  // The pane goes straight to its new place, with no frames between.
  const from = jumping[0]!.scrollTop;
  const to = jumping.at(-1)!.scrollTop;
  expect(to).toBeGreaterThan(from + 20);
  expect(
    jumping.every((s) => Math.abs(s.scrollTop - from) < 1 || Math.abs(s.scrollTop - to) < 1),
  ).toBe(true);
});

import { randomUUID } from 'node:crypto';
import { STARTER_STATUSES } from '../packages/shared/src/statuses';
import { finger } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp, waitForCommentsSync } from './helpers';

// A finger's long press on a comment opens the menu a right click opens (THR-323).

/** `ContextMenuTrigger`'s hold for a menu (`LONG_PRESS_MS` in `components/ui/context-menu.tsx`). */
const LONG_PRESS_MS = 500;
const text = (value: string) => ({ type: 'text', text: value, styles: {} });

test.skip(
  ({ isMobile, browserName }) => !isMobile || browserName !== 'chromium',
  'Touch input through Chromium',
);

async function openTask(page: Page) {
  const { headers } = await signUp(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', headers);
  const workspaceId = String(workspace!.id);
  const projectId = randomUUID();
  const taskId = randomUUID();
  const post = async (path: string, data: unknown) =>
    expect((await page.request.post(path, { headers, data })).status()).toBe(201);
  await post('/api/projects', {
    id: projectId,
    workspaceId,
    name: 'Holding',
    key: 'HOL',
    color: 'teal',
    icon: null,
    position: 'a0',
    statuses: STARTER_STATUSES.map((status) => ({
      ...status,
      id: randomUUID(),
      position: 'a0',
      isDefault: true,
    })),
  });
  await post('/api/tasks', {
    id: taskId,
    projectId,
    title: 'Hold a comment',
    parentId: null,
    position: 'a0',
    description: null,
    descriptionVersion: null,
  });
  await post('/api/comments', {
    id: randomUUID(),
    taskId,
    body: [
      { type: 'paragraph', content: [text('Two things to check first')] },
      { type: 'bulletListItem', content: [text('The outbox')] },
      {
        type: 'bulletListItem',
        content: [{ type: 'link', href: 'https://example.com/', content: [text('The docs')] }],
      },
    ],
  });
  await page.goto(`/w/${workspaceId}/p/${projectId}?view=board&task=${taskId}`);
  await waitForCommentsSync(page);
  const card = page.getByRole('article', { name: 'You commented' });
  await expect(card).toContainText('Two things', { timeout: APP_LOAD_TIMEOUT });
  // The text is redrawn once its editor takes over from the preview.
  await expect(card.locator('.bn-editor')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  return card;
}

// Playwright's Chromium selects no text on a hold, as phones do, so the style that decides it is
// what can be checked here.
const selectable = (words: Locator) =>
  words.evaluate((element) => getComputedStyle(element).userSelect !== 'none');

for (const [layout, viewport] of [
  ['a phone', null],
  ['a tablet', { width: 1280, height: 800 }],
] as const)
  test(`a long press on a comment opens its menu on ${layout}`, async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    if (viewport) await page.setViewportSize(viewport);
    const card = await openTask(page);
    const words = card.getByText('Two things to check first');
    const menu = page.getByRole('menu', { name: 'Comment actions' });
    const touch = await finger(page);

    await touch.press(words, LONG_PRESS_MS);
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText([
      'Reply',
      'Add reaction',
      'Copy text',
      'Edit comment',
      'Delete comment',
    ]);
    // Sliding onto an item and letting go chooses nothing, and turns no tab behind the menu.
    await touch.move(menu.getByRole('menuitem', { name: 'Delete comment' }));
    await touch.lift();
    await expect(menu).toBeVisible();

    await touch.tap(menu.getByRole('menuitem', { name: 'Copy text' }));
    await expect(page.getByText('Comment copied')).toBeVisible();
    await expect(menu).toHaveCount(0);
    expect(await selectable(words)).toBe(false);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      'Two things to check first\n• The outbox\n• The docs',
    );
    await expect(card.getByText('Delete this comment?')).toHaveCount(0);

    // A link and a button keep their own hold.
    for (const target of [
      card.getByRole('link', { name: 'The docs' }),
      card.getByRole('button', { name: 'Reply' }),
    ]) {
      await touch.press(target, LONG_PRESS_MS * 2);
      await expect(menu).toHaveCount(0);
      // Down off the target first, so the lift is no tap on it, nor a swipe between the tabs.
      const { x, y } = (await target.boundingBox())!;
      await touch.move({ x: x + 10, y: y + 60 }, 100);
      await touch.lift();
    }

    // While it is edited, a hold is the editor's, for selecting text.
    await touch.press(words, LONG_PRESS_MS);
    await expect(menu).toBeVisible();
    await touch.lift();
    await touch.tap(menu.getByRole('menuitem', { name: 'Edit comment' }));
    const editor = card.locator('[contenteditable="true"]');
    await expect(editor).toBeVisible();
    const draft = editor.getByText('Two things to check first');
    await touch.press(draft, LONG_PRESS_MS * 2);
    await touch.lift();
    expect(await selectable(draft)).toBe(true);
    await expect(menu).toHaveCount(0);
  });

test('a finger that moves scrolls or turns the tabs without a menu', async ({ page }) => {
  const card = await openTask(page);
  const touch = await finger(page);
  const menu = page.getByRole('menu', { name: 'Comment actions' });
  const box = (await card.boundingBox())!;
  await touch.press({ x: box.x + box.width * 0.85, y: box.y + box.height / 2 }, 50);
  await touch.move({ x: box.x + box.width * 0.2, y: box.y + box.height / 2 }, 250);
  await touch.hold(LONG_PRESS_MS);
  await touch.lift();
  await expect(menu).toHaveCount(0);
  await expect(page.getByRole('tab', { name: 'History' })).toHaveAttribute('aria-selected', 'true');
});

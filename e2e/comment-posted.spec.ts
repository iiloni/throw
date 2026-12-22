import { randomUUID } from 'node:crypto';
import { card, fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

/**
 * Posting a comment brings it into full view (THR-300): in the desktop task pane, the
 * workspace's activity pane, from the pane written beside the thread, and on a phone's task
 * screen above its dock. Before, the thread stayed where it was and the comment just posted
 * could be cut off below the fold.
 */

const pane = (page: Page) => page.getByLabel('Task', { exact: true });
const thread = (page: Page) => page.locator('[data-task-timeline="pane"]');
const besidePane = (page: Page) => page.locator('[data-comment-beside]');
const editorIn = (scope: Locator) => scope.locator('.comment-composer [contenteditable="true"]');
/** The comments in `scope`'s thread, without its history's entries. */
const commentsIn = (scope: Locator) =>
  scope.locator('[role="tabpanel"][id$="-comments"] li[id^="history-"]');

const LONG = Array.from(
  { length: 10 },
  (_, index) =>
    `Point ${index + 1}: the outbox replays every write in order, and a refused one is kept for review rather than dropped.`,
).join(' ');

async function postComments(
  page: Page,
  headers: Record<string, string>,
  taskId: string,
  texts: string[],
) {
  const ids: string[] = [];
  for (const text of texts) {
    const id = randomUUID();
    const response = await page.request.post('/api/comments', {
      headers,
      data: {
        id,
        taskId,
        body: [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }], children: [] }],
      },
    });
    expect(response.status(), await response.text()).toBe(201);
    ids.push(id);
  }
  return ids;
}

/**
 * Whether `item` stands wholly inside what its scroller shows: below its top, and above its
 * foot and whatever covers it (a phone's toolbars and dock, as its scroll padding declares).
 */
function fullyShown(item: Locator) {
  return item.evaluate((element) => {
    const scroller = element.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!scroller) return false;
    const style = getComputedStyle(scroller);
    const view = scroller.getBoundingClientRect();
    const box = element.getBoundingClientRect();
    const top = view.top + (Number.parseFloat(style.scrollPaddingTop) || 0);
    const bottom = view.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0);
    return box.height > 0 && box.top >= top - 1 && box.bottom <= bottom + 1;
  });
}

/** The comment `text` is fully in view, and stays so once everything has settled. */
async function expectPostedInView(page: Page, scope: Locator, text: string) {
  const posted = commentsIn(scope).filter({ hasText: text });
  await expect(posted).toHaveCount(1);
  await expect.poll(() => fullyShown(posted), { timeout: 5000 }).toBe(true);
  await page.waitForTimeout(600);
  expect(await fullyShown(posted)).toBe(true);
}

/**
 * Chromium's scroll anchoring happens to keep a comment posted at the scroller's foot in view
 * by itself, where Firefox's does not: without it, every engine shows what the app does.
 */
const noAnchoring = (page: Page) =>
  page.addStyleTag({ content: '[data-slot="scroll-area-viewport"] { overflow-anchor: none }' });

/**
 * Rests the composer's Send at the foot of what its scroller shows, where a reader who has
 * just written the comment sees it, and sends from there.
 */
async function sendAtFoot(scope: Locator) {
  const send = scope.getByRole('button', { name: 'Send', exact: true });
  await send.evaluate((button) => {
    const scroller = button.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    const padding = Number.parseFloat(getComputedStyle(scroller).scrollPaddingBottom) || 0;
    const foot = scroller.getBoundingClientRect().bottom - padding;
    scroller.scrollTop += button.getBoundingClientRect().bottom + 8 - foot;
  });
  await send.click();
}

/**
 * Sends from the thread's end, then follows the comment above the composer on every painted
 * frame until it has rested: how far it moved down at any step, which the reader sees as the
 * thread bouncing. Sampled where a resize observer on a probe resized each frame is told, after
 * every animation frame callback and layout, just before the paint.
 */
async function sendFromEnd(page: Page, scope: Locator) {
  await scope.evaluate((section) => {
    const panel = section.querySelector('[role="tabpanel"][id$="-comments"]')!;
    const scroller = panel.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    scroller.scrollTop = scroller.scrollHeight;
  });
  await page.waitForTimeout(300);
  const drops = scope.evaluate(
    (section) =>
      new Promise<number>((resolve) => {
        const panel = section.querySelector('[role="tabpanel"][id$="-comments"]')!;
        const scroller = panel.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
        const items = panel.querySelectorAll<HTMLElement>(':scope > ol > li');
        const above = items[items.length - 1]!;
        const at = () => above.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        const probe = document.createElement('div');
        document.body.append(probe);
        let last = at();
        let drop = 0;
        let flip = 0;
        const started = performance.now();
        const observer = new ResizeObserver(() => {
          const now = at();
          drop = Math.max(drop, now - last);
          last = now;
        });
        observer.observe(probe);
        const step = () => {
          flip = 1 - flip;
          probe.style.width = `${flip}px`;
          if (performance.now() - started < 1800) return requestAnimationFrame(step);
          observer.disconnect();
          probe.remove();
          resolve(drop);
        };
        requestAnimationFrame(step);
      }),
  );
  await editorIn(scope).press('ControlOrMeta+Enter');
  // Within the pixel that the prompt's room is rounded to as it takes its height over.
  expect(await drops).toBeLessThanOrEqual(1.5);
}

/** Several lines, so the comment stands taller than the composer's room left in view. */
async function writeLong(page: Page, editor: Locator, label: string) {
  await editor.fill(`${label} line 1`);
  for (let line = 2; line <= 8; line++) {
    await editor.press('Enter');
    await page.keyboard.insertText(`${label} line ${line}`);
  }
}

test('a comment posted in the task pane or on a phone comes into view', async ({
  page,
  browser,
}, testInfo) => {
  testInfo.annotations.push({ type: 'browser version', description: browser.version() });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const f = await fixture(page);
  await postComments(page, f.headers, f.ids['Board parent']!, [LONG, LONG, LONG]);
  await noAnchoring(page);
  await card(page, 'Board parent').click();
  await expect(pane(page)).toBeVisible();
  const history = pane(page).getByRole('region', { name: 'Task history', exact: true });
  await expect(commentsIn(history)).toHaveCount(3, {
    timeout: APP_LOAD_TIMEOUT,
  });

  await history.getByRole('button', { name: 'Write a comment…' }).click();
  const editor = editorIn(history);
  await expect(editor).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await writeLong(page, editor, 'Posted');
  await sendAtFoot(history);
  await expectPostedInView(page, history, 'Posted line 8');

  // With reduced motion it lands in place, as fully.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await history.getByRole('button', { name: 'Write a comment…' }).click();
  await expect(editor).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await writeLong(page, editor, 'Again');
  await sendAtFoot(history);
  await expectPostedInView(page, history, 'Again line 8');
});

test('the comments above never drop as a comment posted at the end opens', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const f = await fixture(page);
  await postComments(page, f.headers, f.ids['Board parent']!, [LONG, LONG, LONG]);
  await card(page, 'Board parent').click();
  const history = pane(page).getByRole('region', { name: 'Task history', exact: true });
  await expect(commentsIn(history)).toHaveCount(3, { timeout: APP_LOAD_TIMEOUT });
  await history.getByRole('button', { name: 'Write a comment…' }).click();
  await expect(editorIn(history)).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
  await page.keyboard.type('The other comments stay put.');
  await sendFromEnd(page, history);
  await expectPostedInView(page, history, 'The other comments stay put.');
});

test.describe('in a workspace', () => {
  test.skip(({ isMobile }) => isMobile, 'Only a desktop workspace has an activity pane');

  async function openExpanded(page: Page) {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const f = await fixture(page);
    const ids = await postComments(page, f.headers, f.ids['Board parent']!, [
      LONG,
      LONG,
      LONG,
      LONG,
      LONG,
      'The latest word.',
    ]);
    await noAnchoring(page);
    await card(page, 'Board parent').click();
    await expect(pane(page)).toBeVisible();
    const expand = pane(page).getByRole('button', { name: 'Expand task' });
    await expect(expand.or(page.locator('[data-task-activity]'))).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    if (await expand.isVisible()) await expand.click();
    await expect(page.locator('[data-task-activity]')).toBeVisible();
    await expect(thread(page).locator(`[id="history-${ids.at(-1)}"]`)).toBeInViewport({
      timeout: APP_LOAD_TIMEOUT,
    });
    return ids;
  }

  test('a comment posted in the activity pane comes into view', async ({ page }) => {
    await openExpanded(page);
    await thread(page)
      .getByRole('button', { name: /Write a comment/ })
      .click();
    const editor = editorIn(thread(page));
    await expect(editor).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await writeLong(page, editor, 'Pane');
    await sendAtFoot(thread(page));
    await expectPostedInView(page, thread(page), 'Pane line 8');
  });

  test('the thread never drops as a comment posted at its end opens', async ({ page }) => {
    await openExpanded(page);
    await thread(page)
      .getByRole('button', { name: /Write a comment/ })
      .click();
    await expect(editorIn(thread(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await page.keyboard.type('The other comments stay put.');
    await sendFromEnd(page, thread(page));
    await expectPostedInView(page, thread(page), 'The other comments stay put.');
  });

  test('a reply written beside the thread lands the thread on it', async ({ page }) => {
    const ids = await openExpanded(page);
    // Answering the first comment, which the thread scrolls up to show beside the composer.
    const first = thread(page).locator(`[id="history-${ids[0]}"]`);
    await first.scrollIntoViewIfNeeded();
    await first.hover();
    await first.getByRole('button', { name: 'Reply' }).click();
    await expect(editorIn(thread(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    // A reply is kept beside a draft.
    await page.keyboard.type('Beside line 0');
    await pane(page)
      .getByRole('button', { name: 'Write beside the comments', exact: true })
      .and(page.locator('[data-comment-beside-toggle]'))
      .click();
    const editor = editorIn(besidePane(page));
    await expect(editor).toBeFocused();
    await expect(besidePane(page).locator('[data-reply-banner]')).toBeVisible();
    await expect(first).toBeInViewport();
    for (let line = 1; line <= 8; line++) {
      await editor.press('Enter');
      await page.keyboard.insertText(`Beside line ${line}`);
    }
    await editor.press('ControlOrMeta+Enter');
    await expect(besidePane(page)).toHaveCount(0);
    await expectPostedInView(page, thread(page), 'Beside line 8');
  });
});

import { randomUUID } from 'node:crypto';
import { card, fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForCommentsSync } from './helpers';

/**
 * The jump to the end in an expanded task's activity pane (THR-283): the thread opens at its
 * latest comment with nothing offered, offers the jump once read back up through the comments,
 * and lands at the latest again.
 */

const pane = (page: Page) => page.getByLabel('Task', { exact: true });
const thread = (page: Page) => page.locator('[data-task-timeline="pane"]');
const scroller = (page: Page) => thread(page).locator('[data-slot="scroll-area-viewport"]');
const jump = (page: Page) => thread(page).getByRole('button', { name: 'Scroll to bottom' });
const box = async (locator: Locator) => (await locator.boundingBox())!;
/**
 * Reads back up through the thread with the wheel, as a reader does, once each of its `count`
 * comments has taken its editor (THR-284): until then the thread is held at its end as they
 * reshape it, and a wheel the browser scrolls a frame late can be taken back there.
 */
async function readBack(page: Page, count: number) {
  await expect(thread(page).locator('[id^="history-"] .bn-editor')).toHaveCount(count, {
    timeout: APP_LOAD_TIMEOUT,
  });
  const at = await box(scroller(page));
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -4000);
      return below(page);
    })
    .toBeGreaterThan(400);
}

const below = (page: Page) =>
  scroller(page).evaluate(
    (element) => element.scrollHeight - element.scrollTop - element.clientHeight,
  );

const paragraph = (index: number) =>
  Array.from(
    { length: 6 },
    () =>
      `Comment ${index + 1}: the outbox replays every write in order, and a refused one is kept for review.`,
  ).join(' ');

async function postComment(
  page: Page,
  headers: Record<string, string>,
  taskId: string,
  text: string,
) {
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
  return id;
}

test.describe('the activity pane’s jump to the end', () => {
  test.skip(({ isMobile }) => isMobile, 'Only a desktop workspace has an activity pane');

  test('stays hidden at the latest comment, shows reading back and lands there again', async ({
    page,
    browser,
  }, testInfo) => {
    testInfo.annotations.push({ type: 'browser version', description: browser.version() });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const f = await fixture(page);
    const taskId = f.ids['Board parent']!;
    const ids: string[] = [];
    for (let index = 0; index < 12; index++)
      ids.push(await postComment(page, f.headers, taskId, paragraph(index)));

    await card(page, 'Board parent').click();
    await expect(pane(page)).toBeVisible();
    // Synced into the card's own thread before the pane opens. Their stream opens last.
    await waitForCommentsSync(page);
    await expect(pane(page).locator(`[id="history-${ids.at(-1)}"]`)).toBeAttached({
      timeout: APP_LOAD_TIMEOUT,
    });

    // Every painted frame while the workspace opens: the jump never shows at the latest.
    const shown = page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          let seen = false;
          const started = performance.now();
          const step = () => {
            if (document.querySelector('[data-task-timeline="pane"] [aria-label="Scroll"]'))
              seen = true;
            if (performance.now() - started > 2500) return resolve(seen);
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
    );
    const expand = pane(page).getByRole('button', { name: 'Expand task' });
    if (await expand.isVisible()) await expand.click();
    await expect(thread(page)).toBeVisible();
    const latest = thread(page).locator(`[id="history-${ids.at(-1)}"]`);
    await expect(latest).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    expect(await shown).toBe(false);
    await expect.poll(() => below(page)).toBeLessThanOrEqual(1);
    await expect(jump(page)).toHaveCount(0);

    // Read back up through the comments: offered, in the thread's corner, clear of its
    // scrollbar.
    await readBack(page, ids.length);
    await expect(jump(page)).toBeVisible();
    const surface = await box(thread(page));
    await expect
      .poll(async () => {
        const pill = await box(jump(page));
        return Math.round(surface.x + surface.width - (pill.x + pill.width));
      })
      .toBeGreaterThanOrEqual(16);
    const pill = await box(jump(page));
    expect(pill.y + pill.height).toBeLessThanOrEqual(surface.y + surface.height - 8);
    const path = testInfo.outputPath('activity-scroll-to-bottom.png');
    await page.screenshot({ path });
    await testInfo.attach('activity pane jump to the end', { path, contentType: 'image/png' });

    await jump(page).click();
    await expect.poll(() => below(page)).toBeLessThanOrEqual(1);
    await expect(latest).toBeInViewport();
    await expect(jump(page)).toHaveCount(0);
  });

  test('jumps at once with reduced motion', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const f = await fixture(page);
    const taskId = f.ids['Board parent']!;
    const ids: string[] = [];
    for (let index = 0; index < 10; index++)
      ids.push(await postComment(page, f.headers, taskId, paragraph(index)));
    await card(page, 'Board parent').click();
    await expect(pane(page)).toBeVisible();
    await waitForCommentsSync(page);
    await expect(pane(page).locator(`[id="history-${ids.at(-1)}"]`)).toBeAttached({
      timeout: APP_LOAD_TIMEOUT,
    });
    const expand = pane(page).getByRole('button', { name: 'Expand task' });
    if (await expand.isVisible()) await expand.click();
    await expect(thread(page).locator(`[id="history-${ids.at(-1)}"]`)).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(jump(page)).toHaveCount(0);
    await readBack(page, ids.length);
    await jump(page).click();
    // No smooth scroll to wait for: the very next frame is at the end.
    expect(
      await scroller(page).evaluate(
        (element) =>
          new Promise<number>((resolve) =>
            requestAnimationFrame(() =>
              resolve(element.scrollHeight - element.scrollTop - element.clientHeight),
            ),
          ),
      ),
    ).toBeLessThanOrEqual(1);
  });
});

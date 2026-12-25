import { randomUUID } from 'node:crypto';
import { card, fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForCommentsSync } from './helpers';

/**
 * The jump to the end in an expanded task's activity pane (THR-283): the thread opens at its
 * latest comment with nothing offered, offers the jump once read back up through the comments,
 * and lands at the latest again. In any task it comes in from the right and leaves to it.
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

type Slide = Record<'enter' | 'exit', { left: number; offset: number }[]>;

/**
 * Follows the jump inside `within` on every frame from now on, as it comes in and as it leaves:
 * where its glass is on the screen, and how far that is right (or, negative, left) of its place.
 */
async function followSlide(page: Page, within: string) {
  await page.evaluate((within) => {
    const slide: Slide = { enter: [], exit: [] };
    Object.assign(window, { jumpSlide: slide });
    const step = () => {
      const toolbar = document.querySelector(`${within} [role="toolbar"][aria-label="Scroll"]`);
      const glass = toolbar?.querySelector('.glass');
      if (toolbar && glass) {
        const { left } = glass.getBoundingClientRect();
        slide[toolbar.hasAttribute('inert') ? 'exit' : 'enter'].push({
          left,
          offset: left - toolbar.getBoundingClientRect().left,
        });
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, within);
  return () => page.evaluate(() => (window as unknown as { jumpSlide: Slide }).jumpSlide);
}

/** It came in from the right and left to the right; its spring may only just pass its place. */
function expectRightward({ enter, exit }: Slide) {
  const cameIn = `came in at ${enter.map(({ left }) => Math.round(left))}`;
  const left = `left along ${exit.map(({ offset }) => Math.round(offset))}`;
  expect(Math.max(...enter.map(({ left }) => left)), cameIn).toBeGreaterThan(
    enter.at(-1)!.left + 10,
  );
  expect(Math.min(...enter.map(({ offset }) => offset)), cameIn).toBeGreaterThan(-5);
  expect(Math.min(...exit.map(({ offset }) => offset)), left).toBeGreaterThan(-5);
  expect(Math.max(...exit.map(({ offset }) => offset)), left).toBeGreaterThan(20);
}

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

test('the jump of a task still opening comes in from the right and leaves to it', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const f = await fixture(page);
  const response = await page.request.post('/api/tasks', {
    headers: f.headers,
    data: {
      id: randomUUID(),
      projectId: f.projectId,
      title: 'Long task',
      statusId: f.status('Build'),
      priority: 3,
      position: 'a2',
      parentId: null,
      description: Array.from({ length: 40 }, (_, index) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: `Step ${index + 1}`, styles: {} }],
        children: [],
      })),
      descriptionVersion: randomUUID(),
    },
  });
  expect(response.status(), await response.text()).toBe(201);
  await expect(card(page, 'Long task')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  // Long from its first frame, the task offers the jump while it is still on its way in.
  const slide = await followSlide(page, '');
  await card(page, 'Long task').click();
  const button = pane(page).getByRole('button', { name: 'Scroll to bottom' });
  await expect(button).toBeVisible();
  await expect(pane(page).locator('.bn-editor[contenteditable="true"]')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await button.click();
  await expect(page.getByRole('toolbar', { name: 'Scroll', exact: true })).toHaveCount(0);
  expectRightward(await slide());
});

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
    const slide = await followSlide(page, '[data-task-timeline="pane"]');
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
    expectRightward(await slide());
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

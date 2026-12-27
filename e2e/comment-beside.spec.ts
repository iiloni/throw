import { randomUUID } from 'node:crypto';
import { card, fixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, waitForCommentsSync } from './helpers';

/**
 * Writing a comment beside the thread (THR-254, ADR 0012): in an expanded task's workspace the
 * composer can take a pane of its own beyond the comments, so a long comment can be read while
 * it is answered. The column steps aside and the card narrows for it.
 */

const pane = (page: Page) => page.getByLabel('Task', { exact: true });
const activity = (page: Page) => page.locator('[data-task-activity]');
const thread = (page: Page) => page.locator('[data-task-timeline="pane"]');
const besidePane = (page: Page) => page.locator('[data-comment-beside]');
const column = (page: Page) => page.locator('[data-task-column]');
const taskCard = (page: Page) => pane(page).locator('[data-task-card]');
const editorIn = (scope: ReturnType<Page['locator']>) =>
  scope.locator('.comment-composer [contenteditable="true"]');
const toggle = (page: Page, name: string) =>
  pane(page)
    .getByRole('button', { name, exact: true })
    .and(page.locator('[data-comment-beside-toggle]'));

const LONG = Array.from(
  { length: 14 },
  (_, index) =>
    `Point ${index + 1}: the outbox replays every write in order, and a refused one is kept for review rather than dropped.`,
).join(' ');

/** Paragraph comments on the task, oldest first, posted as another device would. */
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

/** The activity pane's width on every painted frame until it has rested at `goal`. */
function sampleActivity(page: Page, goal: number) {
  return page.evaluate(
    (goal) =>
      new Promise<number[]>((resolve) => {
        const samples: number[] = [];
        const started = performance.now();
        let rested = 0;
        const step = () => {
          const width =
            document.querySelector('[data-task-activity]')?.getBoundingClientRect().width ?? 0;
          samples.push(width);
          if (Math.abs(width - goal) < 1) rested += 1;
          if (rested >= 3 || performance.now() - started > 4000) return resolve(samples);
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
    goal,
  );
}

const box = async (locator: ReturnType<Page['locator']>) => (await locator.boundingBox())!;

/** The width `locator` comes to rest at: the same on several frames in a row. */
async function restingWidth(locator: ReturnType<Page['locator']>) {
  return locator.evaluate(
    (element) =>
      new Promise<number>((resolve) => {
        let last = -1;
        let same = 0;
        const started = performance.now();
        const step = () => {
          const width = element.getBoundingClientRect().width;
          same = Math.abs(width - last) < 0.01 ? same + 1 : 0;
          last = width;
          if (same >= 5 || performance.now() - started > 4000) return resolve(width);
          requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }),
  );
}

async function openExpanded(page: Page, title: string, withColumn = true) {
  await card(page, title).click();
  await expect(pane(page)).toBeVisible();
  await expect(pane(page).locator('.bn-editor[contenteditable="true"]').first()).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  const expand = pane(page).getByRole('button', { name: 'Expand task' });
  if (await expand.isVisible()) await expand.click();
  await expect(activity(page)).toBeVisible();
  if (withColumn) await expect(column(page)).not.toHaveAttribute('inert');
  // The comments stream opens last. Waiting here lets a task's comments sync in after it opens.
  await waitForCommentsSync(page);
}

test.describe('writing a comment beside the thread', () => {
  test.skip(({ isMobile }) => isMobile, 'Only a desktop workspace has room for it');

  test('answers a long comment side by side, keeping the draft and reply through every move', async ({
    page,
    browser,
  }, testInfo) => {
    testInfo.annotations.push({ type: 'browser version', description: browser.version() });
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const f = await fixture(page);
    const [long] = await postComments(page, f.headers, f.ids['Board parent']!, [
      LONG,
      'A short follow-up.',
      'Another note further down.',
      LONG,
    ]);
    await openExpanded(page, 'Board parent');
    const longItem = thread(page).locator(`[id="history-${long}"]`);
    // The comments posted from the API have to sync in first.
    await expect(longItem).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

    // Replying in the pane: the composer opens under the thread, with the toggle beside Cancel.
    await longItem.hover();
    await longItem.getByRole('button', { name: 'Reply' }).click();
    const below = editorIn(thread(page));
    await expect(below).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await page.keyboard.type('First thoughts');
    // Read once the expanded workspace has finished opening.
    const restingActivity = await restingWidth(activity(page));
    const threadWidth = (await box(thread(page))).width;
    const restingCard = await restingWidth(taskCard(page));

    // Writing beside: the pane widens on painted frames, never back and forth.
    const besideToggle = toggle(page, 'Write beside the comments');
    await expect(besideToggle).toBeVisible();
    const widening = sampleActivity(page, restingActivity + 12 + 360);
    await besideToggle.click();
    const grown = await widening;
    const target = (await box(activity(page))).width;
    expect(target).toBeGreaterThan(restingActivity + 300);
    expect(grown.filter((w) => w > restingActivity + 20 && w < target - 20).length).toBeGreaterThan(
      2,
    );
    for (let index = 1; index < grown.length; index++)
      expect(grown[index]!).toBeGreaterThanOrEqual(grown[index - 1]! - 1);

    // The same draft, its reply and the caret carry over; the column steps aside.
    const beside = editorIn(besidePane(page));
    await expect(beside).toBeFocused();
    await expect(beside).toContainText('First thoughts');
    await expect(besidePane(page)).not.toHaveAttribute('inert');
    await expect(besidePane(page).locator('[data-reply-banner]')).toBeVisible();
    await expect(column(page)).toHaveAttribute('inert', '');
    await expect(thread(page).locator('[data-comment-beside-note]')).toBeVisible();
    await expect(thread(page).locator('.comment-composer')).toHaveCount(0);
    // The thread keeps its width, and the comment answered is marked there and in view.
    expect(Math.abs((await box(thread(page))).width - threadWidth)).toBeLessThan(1.5);
    await expect(longItem).toHaveAttribute('data-reply-target', '');
    await expect(longItem).toBeInViewport();
    // The card gives up room but keeps a measure to read, beside the thread and the composer.
    await expect.poll(async () => (await box(taskCard(page))).width).toBeGreaterThanOrEqual(400);
    expect((await box(taskCard(page))).width).toBeLessThan(restingCard);
    const [cardBox, threadBox, besideBox] = await Promise.all([
      box(taskCard(page)),
      box(thread(page)),
      box(besidePane(page)),
    ]);
    expect(cardBox.x + cardBox.width).toBeLessThanOrEqual(threadBox.x + 1);
    expect(threadBox.x + threadBox.width).toBeLessThanOrEqual(besideBox.x + 1);
    expect(besideBox.x + besideBox.width).toBeLessThanOrEqual(1920);
    await page.screenshot({ path: testInfo.outputPath('beside.png') });

    // The banner shows the comment answered again, after scrolling away from it.
    await thread(page)
      .locator('[data-slot="scroll-area-viewport"]')
      .evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await besidePane(page).locator('[data-reply-show]').click();
    await expect(longItem).toBeInViewport();

    // Its shortcut writes below the thread again, with everything written beside.
    await beside.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' and more');
    await page.keyboard.press('ControlOrMeta+Shift+F');
    await expect(below).toBeFocused();
    await expect(below).toContainText('First thoughts and more');
    await expect(thread(page).locator('[data-reply-banner]')).toBeVisible();
    await expect(column(page)).not.toHaveAttribute('inert');
    await expect(besidePane(page)).toHaveCount(0);
    // Within a pixel: Firefox snaps a pane's fractional width differently once it has moved.
    await expect
      .poll(async () => Math.abs((await box(activity(page))).width - restingActivity))
      .toBeLessThan(1.5);

    // The thread's note collapses the pane too, bringing the comment back below.
    await toggle(page, 'Write beside the comments').click();
    await expect(editorIn(besidePane(page))).toBeFocused();
    await thread(page).locator('[data-comment-beside-note]').click();
    await expect(below).toBeFocused();
    await expect(below).toContainText('First thoughts and more');
    await expect(besidePane(page)).toHaveCount(0);

    // Back beside; a narrower window ends the workspace and the comment returns to the card.
    await toggle(page, 'Write beside the comments').click();
    await expect(editorIn(besidePane(page))).toBeFocused();
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(activity(page)).toHaveCount(0);
    const inline = editorIn(taskCard(page));
    await expect(inline).toContainText('First thoughts and more');
    await expect(taskCard(page).locator('[data-reply-banner]')).toBeVisible();
    await expect(taskCard(page).locator('[data-comment-beside-toggle]')).toHaveCount(0);
    // Wide again, the comment goes back beside: the device remembers the choice.
    await page.setViewportSize({ width: 1920, height: 1080 });
    await expect(editorIn(besidePane(page))).toContainText('First thoughts and more');
    await expect(besidePane(page)).not.toHaveAttribute('inert');

    // Sending posts the reply to the thread and gives the column back.
    await editorIn(besidePane(page)).click();
    await page.keyboard.press('ControlOrMeta+Enter');
    const posted = thread(page).getByRole('article', { name: 'You commented' }).last();
    await expect(posted).toContainText('First thoughts and more');
    await expect(posted.locator('[data-reply-quote]')).toBeVisible();
    await expect(besidePane(page)).toHaveCount(0);
    await expect(column(page)).not.toHaveAttribute('inert');
    await expect(longItem).not.toHaveAttribute('data-reply-target');

    // The next comment opens beside the thread at once; cancelling folds it all back.
    await page.locator('body').press('c');
    await expect(editorIn(besidePane(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await expect(editorIn(besidePane(page))).toHaveText('');
    await besidePane(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(besidePane(page)).toHaveCount(0);
    await expect(thread(page).getByRole('button', { name: /Write a comment/ })).toBeVisible();
  });

  test('a reply not typed yet keeps the comment it answers as the task expands, beside the thread and back', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const f = await fixture(page);
    const [answered] = await postComments(page, f.headers, f.ids['Board parent']!, [
      'Which one?',
      'A short follow-up.',
    ]);
    await waitForCommentsSync(page);
    await card(page, 'Board parent').click();
    // The card's own copy of the thread, and the workspace's: both are there while one takes over.
    const inCard = page.locator('[data-task-timeline=""]');
    const banner = '[data-reply-banner]';
    const item = inCard.locator(`[id="history-${answered}"]`);
    await expect(item).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await item.hover();
    await item.getByRole('button', { name: 'Reply' }).click();
    await expect(editorIn(inCard)).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await expect(inCard.locator(banner)).toBeVisible();

    await pane(page).getByRole('button', { name: 'Expand task' }).click();
    await expect(inCard).toHaveCount(0);
    await expect(editorIn(thread(page))).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await expect(thread(page).locator(banner)).toBeVisible();

    await toggle(page, 'Write beside the comments').click();
    await expect(editorIn(besidePane(page))).toBeFocused();
    await expect(besidePane(page).locator(banner)).toBeVisible();
    await toggle(page, 'Write below the comments').click();
    await expect(besidePane(page)).toHaveCount(0);
    await expect(thread(page).locator(banner)).toBeVisible();

    await pane(page).getByRole('button', { name: 'Show the board' }).click();
    await expect(thread(page)).toHaveCount(0);
    await expect(inCard.locator(banner)).toBeVisible();

    // It is posted as the reply it was begun as.
    await editorIn(inCard).click();
    await page.keyboard.type('This one');
    await page.keyboard.press('ControlOrMeta+Enter');
    const posted = inCard.getByRole('article', { name: 'You commented' }).last();
    await expect(posted).toContainText('This one');
    await expect(posted.locator('[data-reply-quote]')).toBeVisible();
  });

  test('opens the thread at its latest comment, fading its ends, and writes beside it from the prompt', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const f = await fixture(page);
    const taskId = f.ids['Board parent']!;
    const ids = await postComments(page, f.headers, taskId, [LONG, LONG, LONG, 'The latest word.']);
    await openExpanded(page, 'Board parent');
    const scroller = thread(page).locator('[data-slot="scroll-area-viewport"]');
    const area = thread(page).locator('[data-slot="scroll-area"]');
    const fromEnd = () =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      );
    const prompt = thread(page).getByRole('button', { name: /Write a comment/ });

    // Comments sync in after the pane opens; it stays at their end, with the latest and the prompt.
    const latest = thread(page).locator(`[id="history-${ids[3]}"]`);
    await expect(latest).toBeInViewport({ timeout: APP_LOAD_TIMEOUT });
    await expect.poll(fromEnd).toBeLessThan(2);
    await expect(prompt).toBeInViewport();
    // Only the end with more beyond it fades.
    await expect(area).toHaveAttribute('data-edges', '');
    await expect(area).toHaveAttribute('data-more-top', '');
    await expect(area).not.toHaveAttribute('data-more-bottom');
    expect(await scroller.evaluate((element) => getComputedStyle(element).maskImage)).toContain(
      'gradient',
    );

    // Scrolled up by the reader, both ends fade and a comment arriving leaves the place alone.
    await scroller.hover();
    await page.mouse.wheel(0, -500);
    await expect(area).toHaveAttribute('data-more-bottom', '');
    await expect(area).toHaveAttribute('data-more-top', '');
    await expect.poll(fromEnd).toBeGreaterThan(300);
    const reading = await scroller.evaluate((element) => element.scrollTop);
    await postComments(page, f.headers, taskId, ['Another, while reading.']);
    await expect(thread(page).getByText('Another, while reading.')).toHaveCount(1);
    expect(
      Math.abs((await scroller.evaluate((element) => element.scrollTop)) - reading),
    ).toBeLessThan(2);

    // History, newest first, opens at its top; Comments again at their end.
    await thread(page).getByRole('tab', { name: 'History' }).click();
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
    await thread(page)
      .getByRole('tab', { name: /Comments/ })
      .click();
    await expect.poll(fromEnd).toBeLessThan(2);
    await expect(prompt).toBeInViewport();

    // Back at the end by hand, the thread keeps to it as the composer opens below.
    await scroller.hover();
    await page.mouse.wheel(0, -400);
    await expect.poll(fromEnd).toBeGreaterThan(100);
    await page.mouse.wheel(0, 3000);
    await expect.poll(fromEnd).toBeLessThan(2);
    await prompt.click();
    await expect(editorIn(thread(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await expect(thread(page).getByRole('button', { name: 'Send', exact: true })).toBeInViewport({
      ratio: 1,
    });

    // With writing beside chosen, the prompt opens the pane beside with the caret in it.
    await toggle(page, 'Write beside the comments').click();
    await expect(editorIn(besidePane(page))).toBeFocused();
    await besidePane(page).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(besidePane(page)).toHaveCount(0);
    await prompt.click();
    await expect(editorIn(besidePane(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await page.keyboard.type('Written beside');
    await expect(editorIn(besidePane(page))).toContainText('Written beside');
  });

  test('a comment growing before the scroll is told keeps the thread at its end, and a reader where they are', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const f = await fixture(page);
    await postComments(page, f.headers, f.ids['Board parent']!, [LONG, LONG, 'The latest word.']);
    await openExpanded(page, 'Board parent');
    const scroller = thread(page).locator('[data-slot="scroll-area-viewport"]');
    const fromEnd = () =>
      scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      );
    const prompt = thread(page).getByRole('button', { name: /Write a comment/ });
    await expect(thread(page).getByText('The latest word.', { exact: true })).toBeInViewport({
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(thread(page).locator('.comment-body .bn-editor')).toHaveCount(3, {
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect.poll(fromEnd).toBeLessThan(2);

    // Motion also draws after a React commit, between frames: an arriving comment's room can
    // grow after the thread is scrolled and before the browser tells of that scroll, on the next
    // frame. Here the last comment grows at exactly that moment, by its style alone, as there.
    await thread(page).getByRole('tab', { name: 'History' }).click();
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(0);
    const switched = scroller.evaluate(
      (element) =>
        new Promise<{ before: number; grown: number }>((resolve) => {
          const panel = element.querySelector('[role="tabpanel"][id$="-comments"]')!;
          const short = () => element.scrollHeight - element.clientHeight - element.scrollTop;
          new MutationObserver((_, observer) => {
            if (panel.hasAttribute('hidden')) return;
            observer.disconnect();
            const before = short();
            panel.querySelector<HTMLElement>('ol > li:last-child')!.style.paddingBottom = '17px';
            resolve({ before, grown: short() });
          }).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
        }),
    );
    await thread(page)
      .getByRole('tab', { name: /Comments/ })
      .click();
    // It was at its end, and the growth left it short of the new one.
    const { before, grown } = await switched;
    expect(before).toBeLessThan(2);
    expect(grown).toBeGreaterThan(15);
    await expect.poll(fromEnd).toBeLessThan(2);
    await expect(prompt).toBeInViewport({ ratio: 1 });

    // A reader who scrolls up at that same moment keeps their place, then and as it grows on.
    const place = await scroller.evaluate(async (element) => {
      const last = element.querySelector<HTMLElement>('ol > li:last-child')!;
      const frames = async () => {
        for (let index = 0; index < 5; index++)
          await new Promise((resolve) => requestAnimationFrame(resolve));
      };
      await frames();
      // In a task of its own, as input is: scrolled inside a frame, it would only be told of on
      // the next one, after that frame had seen the comment grow.
      await new Promise((resolve) => setTimeout(resolve, 0));
      element.scrollTop -= 60;
      const reading = element.scrollTop;
      last.style.paddingBottom = '34px';
      await frames();
      const after = element.scrollTop;
      last.style.paddingBottom = '51px';
      await frames();
      return { reading, after, later: element.scrollTop };
    });
    expect(Math.abs(place.after - place.reading)).toBeLessThan(2);
    expect(Math.abs(place.later - place.reading)).toBeLessThan(2);
  });

  test('a task opening expanded keeps its thread at the end as its comments take their editors', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const f = await fixture(page);
    await postComments(page, f.headers, f.ids['Board parent']!, [LONG, LONG, LONG, 'Last.']);
    // The device opens tasks expanded from here on.
    await openExpanded(page, 'Earlier position', false);
    await pane(page).getByRole('button', { name: 'Back to the board', exact: true }).click();
    await expect(pane(page)).toHaveCount(0);
    // The comments are on the device before the task opens: their syncing in after it is the
    // thread's own case above, and a slow first sync is not what this measures.
    await expect
      .poll(
        () =>
          page.evaluate(async (taskId) => {
            const { commentsCollection } = await import('/src/lib/collections.ts');
            return [...commentsCollection.values()].filter((comment) => comment.taskId === taskId)
              .length;
          }, f.ids['Board parent']!),
        { timeout: APP_LOAD_TIMEOUT },
      )
      .toBe(4);

    // The thread through the opening, at each frame and between it and the next: a scroll
    // clamped by a task's layout is painted unless it is taken back before the frame. Sampled
    // until every comment has taken its editor and a few frames have settled after.
    const frames = page.evaluate(
      ([comments, timeout]) =>
        new Promise<{ samples: { top: number; max: number }[]; mounted: number }>((resolve) => {
          const samples: { top: number; max: number }[] = [];
          const started = performance.now();
          let mounted = 0;
          let doneAt = 0;
          const sample = () => {
            const scroller = document.querySelector<HTMLElement>(
              '[data-task-timeline="pane"] [data-slot="scroll-area-viewport"]',
            );
            if (scroller)
              samples.push({
                top: scroller.scrollTop,
                max: scroller.scrollHeight - scroller.clientHeight,
              });
          };
          const step = () => {
            sample();
            setTimeout(sample, 0);
            const now = performance.now();
            mounted = document.querySelectorAll(
              '[data-task-timeline="pane"] .comment-body .bn-editor',
            ).length;
            if (!doneAt && mounted >= comments) doneAt = now;
            if ((doneAt && now - doneAt > 500) || now - started > timeout)
              return resolve({ samples, mounted });
            requestAnimationFrame(step);
          };
          requestAnimationFrame(step);
        }),
      [4, APP_LOAD_TIMEOUT] as const,
    );
    await card(page, 'Board parent').click();
    const { samples: painted, mounted } = await frames;
    // The window covers every comment's swap into its editor.
    expect(mounted).toBe(4);
    const arrived = painted.findIndex(({ top, max }) => max > 100 && max - top < 2);
    expect(arrived).toBeGreaterThanOrEqual(0);
    // Its comment bodies swap in their editors once the pane has opened, which clamps the
    // scroll for a moment: no frame shows the thread back at its top.
    expect(painted.slice(arrived).filter(({ top }) => top < 1)).toEqual([]);
    await expect(thread(page).getByText('Last.', { exact: true })).toBeInViewport();
    await expect(thread(page).getByRole('button', { name: /Write a comment/ })).toBeInViewport();
  });

  test("a notification's comment is shown rather than the thread's end", async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const f = await fixture(page);
    const taskId = f.ids['Board parent']!;
    const [first] = await postComments(page, f.headers, taskId, [LONG, LONG, LONG, LONG, 'Last.']);
    // The device opens tasks expanded from here on.
    await openExpanded(page, 'Earlier position', false);
    await pane(page).getByRole('button', { name: 'Back to the board', exact: true }).click();
    await expect(pane(page)).toHaveCount(0);

    await page.evaluate(
      async ([taskId, commentId]) => {
        const { focusComment } = await import('/src/lib/commentFocus.ts');
        focusComment(taskId!, commentId!);
      },
      [taskId, first],
    );
    await card(page, 'Board parent').click();
    await expect(activity(page)).toBeVisible();
    const asked = thread(page).locator(`[id="history-${first}"]`);
    await expect(asked).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    await expect(asked).toBeInViewport();
    const scroller = thread(page).locator('[data-slot="scroll-area-viewport"]');
    // Held there as the rest of the thread lays out.
    await page.waitForTimeout(500);
    await expect(asked).toBeInViewport();
    expect(
      await scroller.evaluate(
        (element) => element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    ).toBeGreaterThan(100);
  });

  test('switches in place with reduced motion', async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fixture(page);
    await openExpanded(page, 'Earlier position', false);
    const resting = await restingWidth(activity(page));
    await page.locator('body').press('ControlOrMeta+Shift+F');
    await expect(editorIn(besidePane(page))).toBeFocused({ timeout: APP_LOAD_TIMEOUT });
    // No frames in between: the pane is at its new width on the next one.
    const widths = await page.evaluate(
      () =>
        new Promise<number[]>((resolve) => {
          const samples: number[] = [];
          const step = () => {
            samples.push(
              document.querySelector('[data-task-activity]')?.getBoundingClientRect().width ?? 0,
            );
            if (samples.length < 3) requestAnimationFrame(step);
            else resolve(samples);
          };
          requestAnimationFrame(step);
        }),
    );
    expect(widths.every((width) => width > resting + 300)).toBe(true);
    await page.keyboard.press('ControlOrMeta+Shift+F');
    await expect(besidePane(page)).toHaveCount(0);
    // React unmounts the pane as soon as the layout jumps back, and Motion draws the width on
    // its next frames: read it on painted frames, which go straight from one width to the other.
    const narrowing = await sampleActivity(page, resting);
    expect(Math.abs(narrowing.at(-1)! - resting)).toBeLessThan(1.5);
    expect(
      narrowing.every(
        (width) => Math.abs(width - resting) < 1.5 || Math.abs(width - widths[0]!) < 1.5,
      ),
    ).toBe(true);
  });
});

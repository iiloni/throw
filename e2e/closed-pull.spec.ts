import { expect, type Page, test } from '@playwright/test';
import { boardAtRest, card, finger, fixture, type Point } from './board-helpers';

const drawer = (page: Page) => page.locator('[data-drawer]');
const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const peek = (page: Page) => page.locator('[data-closed-peek]');
const current = (page: Page) =>
  page.getByRole('navigation', { name: 'Columns' }).locator('[aria-current="page"]');
const width = (page: Page) => page.viewportSize()!.width;

/** Where a pull begins: mid-column, well inside the right edge and clear of the dock. */
async function middle(page: Page, name: string): Promise<Point> {
  const box = (await column(page, name).boundingBox())!;
  return { x: box.x + box.width * 0.7, y: box.y + box.height * 0.45 };
}

/** How far the pill has come in from the screen's right edge. */
const peeked = async (page: Page) => width(page) - (await peek(page).boundingBox())!.x;

/** Waits until the pager rests on its last page: a pull never starts while it is still snapping. */
async function pagerAtEnd(page: Page) {
  await expect(current(page)).toHaveAttribute('aria-label', /^Review, /);
  const pager = page.locator('[data-pager]');
  const end = () =>
    pager.evaluate(
      (element) => element.scrollLeft + element.clientWidth >= element.scrollWidth - 1,
    );
  await expect.poll(end).toBe(true);
  // Still there a moment later, not passing through on a fling's snap.
  await page.waitForTimeout(200);
  await expect.poll(end).toBe(true);
  await boardAtRest(page);
}

async function turnToLast(page: Page) {
  await page.getByRole('button', { name: /^Review, / }).click();
  await pagerAtEnd(page);
}

test.describe('on a phone', () => {
  test.beforeEach(({ isMobile, browserName }) => {
    test.skip(!isMobile, 'Closed tasks are a rail on a desktop; the pull is the phone’s.');
    test.skip(browserName !== 'chromium', 'Real touches come through Chromium’s input domain');
  });

  test('pulling past the last column opens the closed tasks; short of it springs back', async ({
    page,
  }, info) => {
    await fixture(page);
    await boardAtRest(page);
    const tray = drawer(page);
    await expect(current(page)).toHaveAttribute('aria-label', /^Build, /);

    // From an earlier column the swipe turns the page, as it always has. Well past half the
    // page, so the snap turns it however slowly a loaded runner delivers the moves.
    let touch = await finger(page);
    let from = await middle(page, 'Build');
    const across = width(page);
    await touch.press({ x: across * 0.85, y: from.y }, 30);
    await touch.move({ x: across * 0.1, y: from.y }, 200);
    await touch.lift();
    await pagerAtEnd(page);
    await expect(tray).not.toHaveAttribute('data-page', 'closed');

    // On the last column, a short pull peeks the pill in and springs it back on release.
    from = await middle(page, 'Review');
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x - 60, y: from.y }, 200);
    await expect.poll(() => peeked(page)).toBeGreaterThan(15);
    await expect(peek(page)).not.toHaveAttribute('data-armed', '');
    await touch.hold(150);
    await touch.lift();
    await expect.poll(() => peeked(page)).toBeLessThanOrEqual(0);
    await page.waitForTimeout(300);
    await expect(tray).not.toHaveAttribute('data-page', 'closed');
    await expect(current(page)).toHaveAttribute('aria-label', /^Review, /);

    // Past the release distance it arms, follows with resistance, and opens Closed on release.
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x - 200, y: from.y + 10 }, 280);
    await expect(peek(page)).toHaveAttribute('data-armed', '');
    const shown = await peeked(page);
    expect(shown).toBeGreaterThan(40);
    expect(shown).toBeLessThan(200);
    await page.screenshot({ path: info.outputPath('closed-pull-armed.png') });
    await touch.lift();
    await expect(tray).toHaveAttribute('data-page', 'closed');
    await expect(tray.getByRole('article', { name: /Finished$/ })).toBeVisible();
    await expect.poll(() => peeked(page)).toBeLessThanOrEqual(0);
    // No card beneath the finger was opened.
    await expect(page).not.toHaveURL(/task=/);
    await page.waitForTimeout(500);
    await page.screenshot({ path: info.outputPath('closed-pull-open.png') });
  });

  test('not while a card is held or cards are selected', async ({ page }) => {
    await fixture(page);
    await boardAtRest(page);
    await turnToLast(page);
    const tray = drawer(page);

    // A card held still is picked up; carrying it left is the card's, not a pull.
    let touch = await finger(page);
    await touch.press(card(page, 'Review this'), 500);
    await touch.move({ x: 140, y: 420 }, 300);
    await expect(peek(page)).not.toHaveAttribute('data-armed', '');
    expect(await peeked(page)).toBeLessThanOrEqual(0);
    await touch.lift();
    await page.waitForTimeout(600);
    await expect(tray).not.toHaveAttribute('data-page', 'closed');
    await boardAtRest(page);

    // A long press selects a card; the screen is the selection's then.
    touch = await finger(page);
    await touch.press(card(page, 'Review this'), 700);
    await touch.lift();
    const selected = page.getByText('1 selected');
    await expect(selected).toBeVisible();
    const from = await middle(page, 'Review');
    touch = await finger(page);
    await touch.press({ x: from.x, y: from.y + 80 }, 30);
    await touch.move({ x: from.x - 220, y: from.y + 80 }, 280);
    await touch.lift();
    await page.waitForTimeout(500);
    await expect(selected).toBeVisible();
    await expect(tray).not.toHaveAttribute('data-page', 'closed');
  });

  test('a swipe in from the right edge is left to the system’s back gesture', async ({ page }) => {
    await fixture(page);
    await boardAtRest(page);
    await turnToLast(page);
    const { y } = await middle(page, 'Review');
    const touch = await finger(page);
    await touch.press({ x: width(page) - 8, y }, 30);
    await touch.move({ x: width(page) - 240, y }, 280);
    expect(await peeked(page)).toBeLessThanOrEqual(0);
    await touch.lift();
    await page.waitForTimeout(500);
    await expect(drawer(page)).not.toHaveAttribute('data-page', 'closed');
  });

  test('with reduced motion the columns stay still and the pill goes at once', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fixture(page);
    await boardAtRest(page);
    await turnToLast(page);
    const pager = page.locator('[data-pager]');
    const from = await middle(page, 'Review');
    const touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x - 200, y: from.y }, 280);
    await expect(peek(page)).toHaveAttribute('data-armed', '');
    // No rubber band: the columns do not give to the pull.
    expect(await pager.evaluate((element) => getComputedStyle(element).transform)).toBe('none');
    // Brought back short, it is let go of in the frame after release, with no spring.
    await touch.move({ x: from.x - 20, y: from.y }, 200);
    await touch.lift();
    const opacities = await peek(page).evaluate(async (element) => {
      const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const seen: string[] = [];
      for (let index = 0; index < 10; index++) {
        seen.push(getComputedStyle(element).opacity);
        await frame();
      }
      return seen;
    });
    expect(new Set(opacities)).toEqual(new Set(['0']));
    await expect(drawer(page)).not.toHaveAttribute('data-page', 'closed');
  });
});

test.describe('in Firefox at a phone’s width', () => {
  test.use({ viewport: { width: 412, height: 839 }, hasTouch: true });
  test.beforeEach(({ browserName }) => {
    test.skip(browserName !== 'firefox', 'The Chromium projects drive real touches above');
  });

  /** Gecko gives a page no input-domain touches: the swipe is dispatched as touch events. */
  async function swipe(page: Page, from: Point, { dx = 0, dy = 0 }) {
    await page.evaluate(
      async ({ from, dx, dy }) => {
        const target = document.elementFromPoint(from.x, from.y)!;
        const at = (t: number) => [
          new Touch({ identifier: 1, target, clientX: from.x + dx * t, clientY: from.y + dy * t }),
        ];
        const send = (type: string, touches: Touch[], changed: Touch[]) =>
          target.dispatchEvent(
            new TouchEvent(type, {
              touches,
              targetTouches: touches,
              changedTouches: changed,
              bubbles: true,
              cancelable: true,
            }),
          );
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        send('touchstart', at(0), at(0));
        for (let step = 1; step <= 12; step++) {
          await frame();
          send('touchmove', at(step / 12), at(step / 12));
        }
        send('touchend', [], at(1));
      },
      { from, dx, dy },
    );
  }

  test('pulling past the last column opens the closed tasks', async ({ page }) => {
    await fixture(page);
    await boardAtRest(page);
    await turnToLast(page);
    const tray = drawer(page);
    const from = await middle(page, 'Review');
    // Short of the release distance it springs back.
    await swipe(page, from, { dx: -60 });
    await page.waitForTimeout(400);
    await expect(tray).not.toHaveAttribute('data-page', 'closed');
    await swipe(page, from, { dx: -220 });
    await expect(tray).toHaveAttribute('data-page', 'closed');
    await expect(tray.getByRole('article', { name: /Finished$/ })).toBeVisible();
  });
});

import { boardAtRest, card, finger, fixture, type Point, settled } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';

const drawer = (page: Page) => page.getByRole('region', { name: 'Backlog', exact: true });
const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const viewport = (region: Locator) => region.locator('[data-radix-scroll-area-viewport]').first();
const raised = (page: Page) =>
  page.locator('[data-drawer][data-detent="half"], [data-drawer][data-detent="full"]');
const top = async (target: Locator) => (await target.boundingBox())!.y;

/** A point on the column just above the dock, where its cards end or its background shows. */
async function foot(page: Page, name = 'Build'): Promise<Point> {
  const box = (await column(page, name).boundingBox())!;
  const dock = await top(drawer(page));
  return { x: box.x + box.width / 2, y: dock - 24 };
}

async function scrollTo(page: Page, name: string, where: 'top' | 'end') {
  await viewport(column(page, name)).evaluate((element, where) => {
    element.scrollTop = where === 'top' ? 0 : element.scrollHeight;
  }, where);
}

test.describe('on a phone', () => {
  test.beforeEach(({ isMobile, browserName }) => {
    test.skip(!isMobile, 'The backlog drawer is the phone’s; a desktop has its rail.');
    test.skip(browserName !== 'chromium', 'Real touches come through Chromium’s input domain');
  });

  test('a swipe up from the board raises the backlog with the finger', async ({ page }, info) => {
    const { add } = await fixture(page);
    // Enough cards that the column scrolls, and a swipe up mid-column is the column's.
    for (let index = 0; index < 10; index++) await add(`Filler ${index}`, 'Build', 4, `b${index}`);
    await expect(card(page, 'Filler 9')).toHaveCount(1);
    await boardAtRest(page);
    const tray = drawer(page);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    const resting = await top(await settled(tray));

    // Mid-column, the swipe scrolls the column and leaves the drawer alone.
    await scrollTo(page, 'Build', 'top');
    const list = viewport(column(page, 'Build'));
    let touch = await finger(page);
    const middle = await foot(page);
    await touch.press({ x: middle.x, y: middle.y - 120 }, 30);
    await touch.move({ x: middle.x, y: middle.y - 320 }, 200);
    await touch.lift();
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeGreaterThan(40);
    await page.waitForTimeout(500);
    await expect(tray).toHaveAttribute('data-detent', 'closed');

    // At the column's end, the drawer follows the finger up, then settles at half on release.
    await scrollTo(page, 'Build', 'end');
    await page.waitForTimeout(300);
    const from = await foot(page);
    const pressed = await list.evaluate((element) => element.scrollTop);
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x, y: from.y - 260 }, 240);
    // Held, it is where the finger has taken it, not yet at a detent, and the column is still.
    await expect.poll(() => top(tray)).toBeLessThan(resting - 150);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    expect(await list.evaluate((element) => element.scrollTop)).toBe(pressed);
    await page.screenshot({ path: info.outputPath('backlog-pull.png') });
    await touch.lift();
    await expect(tray).toHaveAttribute('data-detent', 'half');
    await expect(tray.getByRole('article', { name: /Idea for later$/ })).toBeVisible();
    // No card beneath the finger was opened.
    await expect(page).not.toHaveURL(/task=/);
    await page.waitForTimeout(500);
    await page.screenshot({ path: info.outputPath('backlog-raised.png') });
    await tray.getByRole('button', { name: /^Backlog \d+$/ }).click();
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    await expect.poll(() => top(tray)).toBe(resting);

    // A short, slow swipe springs back to the dock.
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x, y: from.y - 50 }, 240);
    await touch.hold(200);
    await touch.lift();
    await page.waitForTimeout(600);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    await expect.poll(() => top(tray)).toBe(resting);

    // Sideways belongs to the columns.
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x - 220, y: from.y - 60 }, 240);
    await touch.lift();
    await page.waitForTimeout(600);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
  });

  test('not while a task is open or cards are selected', async ({ page }) => {
    await fixture(page);
    await boardAtRest(page);
    const tray = drawer(page);

    await card(page, 'Review this').click();
    await expect(page).toHaveURL(/task=/);
    let touch = await finger(page);
    await touch.press({ x: 200, y: 600 }, 30);
    await touch.move({ x: 200, y: 340 }, 240);
    await touch.lift();
    await page.waitForTimeout(500);
    // The task screen may take the swipe as its own dismissal; the drawer never rises for it.
    await expect(raised(page)).toHaveCount(0);
    if (/task=/.test(page.url())) await page.goBack();
    await expect(page).not.toHaveURL(/task=/);
    await boardAtRest(page);

    // A long press selects a card; the drawer is the selection's then.
    touch = await finger(page);
    await touch.press(card(page, 'Review this'), 700);
    await touch.lift();
    const moveTarget = page.getByText('1 selected');
    await expect(moveTarget).toBeVisible();
    const from = await foot(page, 'Review');
    touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x, y: from.y - 260 }, 240);
    await touch.lift();
    await page.waitForTimeout(500);
    await expect(moveTarget).toBeVisible();
    await expect(tray).toHaveAttribute('data-detent', 'closed');
  });

  test('with reduced motion the drawer is placed at once on release', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fixture(page);
    await boardAtRest(page);
    const tray = drawer(page);
    const from = await foot(page);
    const touch = await finger(page);
    await touch.press(from, 30);
    await touch.move({ x: from.x, y: from.y - 260 }, 240);
    await touch.lift();
    await expect(tray).toHaveAttribute('data-detent', 'half');
    // Placed in the frame after letting go, then still: no spring frames on the way.
    const tops = await tray.evaluate(async (element) => {
      // Once it is painted. The app may draw later in the same frame than this asks for it.
      const frame = () =>
        new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve)));
      await frame();
      await frame();
      const seen: number[] = [];
      for (let index = 0; index < 20; index++) {
        seen.push(Math.round(element.getBoundingClientRect().top));
        await frame();
      }
      return seen;
    });
    expect([...new Set(tops)]).toHaveLength(1);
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

  test('a swipe up from the board raises the backlog', async ({ page }) => {
    await fixture(page);
    await boardAtRest(page);
    const tray = drawer(page);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    const from = await foot(page);
    await swipe(page, from, { dy: -280 });
    await expect(tray).toHaveAttribute('data-detent', 'half');
    await expect(page).not.toHaveURL(/task=/);
    await tray.getByRole('button', { name: /^Backlog \d+$/ }).click();
    await expect(tray).toHaveAttribute('data-detent', 'closed');
    // Sideways belongs to the columns.
    await swipe(page, from, { dx: -200, dy: -60 });
    await page.waitForTimeout(400);
    await expect(tray).toHaveAttribute('data-detent', 'closed');
  });
});

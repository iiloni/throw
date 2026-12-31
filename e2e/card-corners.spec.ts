import { positionsBetween } from '../packages/shared/src/position';
import { card, carry, finger, fixture, settled, workspaceFixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';

/**
 * A card cut off at the top or bottom of a list takes round corners from the list's mask
 * (`.card-scroller` in styles.css). They have to be drawn at the cards' own edges: further in,
 * they cut a notch into the card and leave a strip of it standing outside.
 */

/** Tasks of one priority, so a held card folds none of them away. */
async function fill(board: Awaited<ReturnType<typeof fixture>>, status: string, count = 24) {
  const positions = positionsBetween(null, null, count);
  await Promise.all(
    positions.map((position, index) =>
      board.add(`${status} card ${index + 1}`, status, 3, position),
    ),
  );
}

/** How far in from a list's sides its mask rounds, and its cards in view begin and end. */
const insets = (region: Locator) =>
  region.locator('.card-scroller').evaluate((list) => {
    const style = getComputedStyle(list);
    // The images' own commas stand inside brackets; those between two layers don't.
    let depth = 0;
    let images = '';
    for (const char of style.maskImage) {
      if (char === ')') depth--;
      if (depth === 0) images += char;
      if (char === '(') depth++;
    }
    const kinds = images.split(',').map((image) => image.trim());
    const rounds = style.maskPosition
      .split(',')
      .filter((_, layer) => kinds[layer]?.startsWith('radial-gradient'))
      .map((position) => Number(/([\d.]+)px/.exec(position)?.[1]));
    const box = list.getBoundingClientRect();
    // Their places, not the cards: one that would take a held card as its subtask grows a little.
    const cards = [...list.querySelectorAll('article')]
      .map((article) => article.closest('[data-slot]')!.getBoundingClientRect())
      .filter((at) => at.height > 0 && at.bottom > box.top && at.top < box.bottom);
    return {
      // Top left, top right, bottom left, bottom right.
      rounds,
      left: Math.min(...cards.map((at) => at.left)) - box.left,
      right: box.right - Math.max(...cards.map((at) => at.right)),
    };
  });

async function expectAgreement(region: Locator, inset: number) {
  await expect(async () => {
    const { rounds, left, right } = await insets(region);
    expect(left).toBeCloseTo(inset, 0);
    expect(right).toBeCloseTo(inset, 0);
    expect(rounds).toHaveLength(4);
    for (const [corner, edge] of [left, right, left, right].entries())
      expect(rounds[corner]).toBeCloseTo(edge, 0);
  }).toPass({ timeout: 5_000 });
}

/** Scrolls a list so that a card is cut off at each end, then checks where both are rounded. */
async function expectRoundedAtCards(region: Locator, inset: number) {
  const list = region.locator('.card-scroller');
  // The tasks may still be on their way in, and a list grows as they come.
  await expect(async () => {
    await list
      .locator('[data-slot="scroll-area-viewport"]')
      .evaluate((viewport) => viewport.scrollTo({ top: 130 }));
    await expect(list).toHaveAttribute('data-more-top', { timeout: 500 });
    await expect(list).toHaveAttribute('data-more-bottom', { timeout: 500 });
  }).toPass({ timeout: 10_000 });
  await expectAgreement(region, inset);
}

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'A phone has no rails');

  const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

  test('a rail rounds its cut off cards at their edges, as a column and as a gallery', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const board = await fixture(page, true);
    await Promise.all([fill(board, 'Ideas', 40), fill(board, 'Done', 40), fill(board, 'Build')]);
    await expectRoundedAtCards(region(page, 'Build'), 14);
    for (const [name, tasks] of [
      ['backlog', 'Backlog tasks'],
      ['closed', 'Closed tasks'],
    ] as const) {
      const opener = page.getByRole('button', { name: new RegExp(`^Open ${name},`) });
      if (await opener.count()) await opener.click();
      const rail = region(page, tasks);
      await expect(rail).toBeVisible();
      await expectRoundedAtCards(rail, 8);
      const aside = page.getByRole('complementary', { name: new RegExp(`^${name}$`, 'i') });
      await aside.getByRole('button', { name: 'Open as a gallery' }).click();
      await expect(aside.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await expectRoundedAtCards(rail, 8);
      await aside.getByRole('button', { name: 'Back to a column' }).click();
    }
  });

  test('a rail keeps them at the cards’ edges while its own edge is dragged', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 700 });
    const board = await fixture(page, true);
    await fill(board, 'Ideas', 40);
    const opener = page.getByRole('button', { name: /^Open backlog,/ });
    if (await opener.count()) await opener.click();
    const rail = region(page, 'Backlog tasks');
    await expectRoundedAtCards(rail, 8);
    const handle = page.getByRole('separator', { name: 'Resize backlog' });
    const grip = (await (await settled(handle)).boundingBox())!;
    const x = grip.x + grip.width / 2;
    const y = grip.y + grip.height / 2;
    const { width } = (await rail.boundingBox())!;
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (const by of [75, 150, 300]) {
      await page.mouse.move(x + by, y, { steps: 6 });
      await expect.poll(async () => (await rail.boundingBox())!.width).toBeCloseTo(width + by, 0);
      await expectRoundedAtCards(rail, 8);
    }
    await page.mouse.up();
  });

  test('the board beside a task keeps them at the cards’ edges as a held card narrows the gutters', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 884, height: 700 });
    const board = await fixture(page, true);
    await fill(board, 'Build');
    await card(page, 'Build card 1').click();
    const compact = page.locator('[data-compact-board]');
    await expect(compact).toBeVisible();
    const build = compact.getByRole('region', { name: 'Build', exact: true });
    await expectRoundedAtCards(build, 14);
    await carry(page, card(page, 'Build card 5'), [{ x: 200, y: 330 }], { drop: false });
    await expectRoundedAtCards(build, 6);
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expectRoundedAtCards(build, 14);
  });

  test('the cross-project board’s lanes beside a task do the same', async ({ page }) => {
    await page.setViewportSize({ width: 884, height: 420 });
    await workspaceFixture(page);
    await card(page, 'Bake bread').click();
    const compact = page.locator('[data-compact-board]');
    const active = compact.getByRole('region', { name: 'Active', exact: true });
    await expect(active).toBeVisible();
    await expectAgreement(active, 14);
    await carry(page, card(page, 'Water tomatoes'), [{ x: 200, y: 250 }], { drop: false });
    await expectAgreement(active, 6);
    await page.keyboard.press('Escape');
    await page.mouse.up();
  });
});

test.describe('phone', () => {
  test.skip(({ isMobile, browserName }) => !isMobile || browserName !== 'chromium', 'Touch input');

  test('a column rounds its cut off cards at their edges, also while a card is held', async ({
    page,
  }) => {
    const board = await fixture(page, true);
    await fill(board, 'Build');
    const build = page.getByRole('region', { name: 'Build', exact: true });
    await expectRoundedAtCards(build, 14);
    const touch = await finger(page);
    const { x, y } = (await (await settled(card(page, 'Build card 4'))).boundingBox())!;
    await touch.press({ x: x + 60, y: y + 20 });
    await touch.move({ x: x + 90, y: 380 });
    await expectRoundedAtCards(build, 6);
    await touch.lift();
    await expectRoundedAtCards(build, 14);
  });
});

import { expect, type Locator, type Page, test } from '@playwright/test';
import { card, fixture, workspaceFixture } from './board-helpers';

type Side = 'left' | 'right';

const scroller = (page: Page) => page.locator('[data-slot="scroll-area"][data-seam]');
const viewport = (seam: Locator) => seam.locator(':scope > [data-slot="scroll-area-viewport"]');

/**
 * The fade at one side of the board, as it is drawn now: a sticky rail's at its inner edge where
 * one lies over that end of the scroller, the scroller's own otherwise. Its opacity, and its box.
 */
function fadeAt(page: Page, side: Side) {
  return page.evaluate((at) => {
    const rail = document.querySelector<HTMLElement>(
      `[data-board-row] > .board-rail[data-side="${at === 'left' ? 'start' : 'end'}"] > [data-side-fade]`,
    );
    const element =
      rail ??
      document.querySelector<HTMLElement>(
        `[data-slot="scroll-area"][data-seam] > [data-side-fade="${at}"]`,
      )!;
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return {
      opacity: Number(getComputedStyle(element).opacity),
      rail: rail !== null,
      box: { left, right, top, bottom },
    };
  }, side);
}
/** The fade's opacity at one side: 0 while nothing runs on that way, 1 while columns do. */
const fade = async (page: Page, side: Side) => (await fadeAt(page, side)).opacity;

/**
 * A card cut where the columns end at one side, and the card that the topmost element at a
 * point in the fade over it belongs to: the same one, as the fade takes no pointer. Null until
 * a cut card takes a point there (the pane may still be sliding).
 */
async function hitInFade(page: Page, side: Side) {
  const { box } = await fadeAt(page, side);
  return scroller(page).evaluate(
    (root, [area, at]) => {
      const edge = at === 'right' ? area.right : area.left;
      const width = area.right - area.left;
      const cards = [...root.querySelectorAll<HTMLElement>('[data-card-id]:not([data-overlay])')];
      for (const depth of [0.5, 0.25, 0.75].map((share) => share * width)) {
        const x = at === 'right' ? edge - depth : edge + depth;
        for (const item of cards) {
          const card = item.getBoundingClientRect();
          if (card.left >= x || card.right <= x) continue;
          if (at === 'right' ? card.right <= edge : card.left >= edge) continue;
          const owner = document
            .elementFromPoint(x, card.top + card.height / 2)
            ?.closest<HTMLElement>('[data-card-id]');
          if (owner) return { cut: item.dataset.cardId, hit: owner.dataset.cardId };
        }
      }
      return null;
    },
    [box, side] as const,
  );
}

/** A card in the fade at one side still takes the pointer. */
async function takesPointer(page: Page, side: Side) {
  await expect.poll(() => hitInFade(page, side)).not.toBeNull();
  const hit = await hitInFade(page, side);
  expect(hit?.hit).toBe(hit?.cut);
}

/**
 * Where a sticky rail lies over its end of the scroller, the fade stands at the rail's inner
 * edge; without one, at the scroller's own end.
 */
async function fadeStands(page: Page, side: Side, rail: 'Backlog' | 'Closed' | null) {
  await expect
    .poll(async () => {
      const [{ box, rail: onRail }, edge] = await Promise.all([
        fadeAt(page, side),
        rail
          ? page.getByRole('complementary', { name: rail, exact: true }).boundingBox()
          : scroller(page).boundingBox(),
      ]);
      if (onRail !== (rail !== null)) return Number.POSITIVE_INFINITY;
      // A rail's fade lies outside it, at its inner edge; the scroller's, inside its end.
      const at = rail
        ? side === 'left'
          ? box.left - (edge!.x + edge!.width)
          : box.right - edge!.x
        : side === 'left'
          ? box.left - edge!.x
          : box.right - (edge!.x + edge!.width);
      return Math.abs(at);
    })
    .toBeLessThan(2);
}

/** Nothing on the board's scroller is masked or restyled per frame: the fades are scrims. */
async function noSeamMask(seam: Locator) {
  const style = await viewport(seam).evaluate((element) => ({
    mask: getComputedStyle(element).maskImage,
    inline: element.getAttribute('style') ?? '',
  }));
  expect(style.mask).toBe('none');
  expect(style.inline).not.toContain('--inset');
}

/** The window the boards' columns fit in, and one too narrow for them with no task open. */
const ROOMY = { width: 1280, height: 800 };
const NARROW = { width: 900, height: 800 };

/**
 * With no task open, columns that run on past the board's right end fade there too, as they
 * do at its start: before a sticky closed rail, or at the window's edge without one.
 */
async function assertShutSide(page: Page, { stickyClosed = false } = {}) {
  const seam = scroller(page);
  await expect(page.locator('[data-task-pane-frame]')).toHaveCount(0);
  await noSeamMask(seam);
  await expect(seam).not.toHaveAttribute('data-more-right');
  await expect.poll(() => fade(page, 'right')).toBe(0);

  await page.setViewportSize(NARROW);
  await expect(seam).toHaveAttribute('data-more-right', '');
  await expect.poll(() => fade(page, 'right')).toBe(1);
  await fadeStands(page, 'right', stickyClosed ? 'Closed' : null);
  await takesPointer(page, 'right');
  if (process.env.SEAM_SHOTS) {
    await page.screenshot({
      path: `${process.env.SEAM_SHOTS}-${test.info().title}-shut-${Date.now()}.png`,
    });
  }

  // Scrolled to the end, nothing is cut there and nothing fades there.
  await viewport(seam).evaluate((element) => element.scrollTo({ left: element.scrollWidth }));
  await expect(seam).not.toHaveAttribute('data-more-right');
  await expect.poll(() => fade(page, 'right')).toBe(0);
  await viewport(seam).evaluate((element) => element.scrollTo({ left: 0 }));

  // Given room again, the columns fit and the fade eases out.
  await page.setViewportSize(ROOMY);
  await expect(seam).not.toHaveAttribute('data-more-right');
  await expect.poll(() => fade(page, 'right')).toBe(0);
}

async function assertSides(
  page: Page,
  opener: Locator,
  { stickyClosed = false, stickyBacklog = false } = {},
) {
  await assertShutSide(page, { stickyClosed });
  const seam = scroller(page);

  await opener.click();
  const handle = page.getByRole('separator', { name: 'Resize task' });
  await expect(handle).toBeVisible();
  // The board runs on under the open task: the fade stands at its edge.
  await expect(seam).toHaveAttribute('data-more-right', '');
  await expect.poll(() => fade(page, 'right')).toBe(1);
  await expect.poll(() => fade(page, 'left')).toBe(0);

  // A sticky closed rail lies over the scroller's end: the fade stands at its edge instead.
  await fadeStands(page, 'right', stickyClosed ? 'Closed' : null);

  // A card in the fade still takes the pointer.
  await takesPointer(page, 'right');

  // Nor does the fade stand in the handle's way. It narrows the task: widened, it would leave
  // the board too little room for its rails, and the board would take its compact layout.
  // Grab it where the pane came to rest, not where it was while sliding open.
  let last = Number.NaN;
  await expect
    .poll(async () => {
      const x = (await handle.boundingBox())?.x ?? Number.NaN;
      const still = x === last;
      last = x;
      return still;
    })
    .toBe(true);
  const grip = (await handle.boundingBox())!;
  const before = Number(await handle.getAttribute('aria-valuenow'));
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page.mouse.down();
  await page.mouse.move(grip.x + grip.width / 2 + 60, grip.y + grip.height / 2, { steps: 6 });
  await page.mouse.up();
  await expect
    .poll(async () => Number(await handle.getAttribute('aria-valuenow')))
    .toBeLessThan(before - 40);

  // Scrolled along, the columns that leave on the left fade too, at a sticky backlog rail's
  // edge where one lies over the scroller's start.
  await viewport(seam).evaluate((element) => element.scrollTo({ left: 160 }));
  await expect(seam).toHaveAttribute('data-more-left', '');
  await expect.poll(() => fade(page, 'left')).toBe(1);
  // Beside a sticky backlog rail, the strip the fade covers is its edge's grip.
  await fadeStands(page, 'left', stickyBacklog ? 'Backlog' : null);
  if (!stickyBacklog) await takesPointer(page, 'left');
  await noSeamMask(seam);
  if (process.env.SEAM_SHOTS) {
    await page.screenshot({
      path: `${process.env.SEAM_SHOTS}-${test.info().title}-${Date.now()}.png`,
    });
  }

  // Scrolled to either end, nothing is cut there and nothing fades there.
  await viewport(seam).evaluate((element) => element.scrollTo({ left: element.scrollWidth }));
  await expect(seam).not.toHaveAttribute('data-more-right');
  await expect.poll(() => fade(page, 'right')).toBe(0);
  await viewport(seam).evaluate((element) => element.scrollTo({ left: 0 }));
  await expect(seam).not.toHaveAttribute('data-more-left');
  await expect.poll(() => fade(page, 'left')).toBe(0);
  await expect.poll(() => fade(page, 'right')).toBe(1);

  // Once the pane has gone the columns fit again, and the fade eases out.
  await page.getByRole('button', { name: 'Back to the board', exact: true }).click();
  await expect.poll(() => fade(page, 'right')).toBe(0);
  await expect(page.locator('[data-task-pane-frame]')).toHaveCount(0);
}

test.describe('board side fades', () => {
  test.skip(({ isMobile }) => isMobile, 'The split view is desktop only.');

  test('fade the project board at the closed rail, the open task and the backlog, the closed rail bound or not', async ({
    page,
  }) => {
    await page.setViewportSize(ROOMY);
    await fixture(page);
    // Sticky rails stand at both ends: the columns fade where they meet them.
    await assertSides(page, card(page, 'Low priority'), {
      stickyClosed: true,
      stickyBacklog: true,
    });

    // Bound, the closed rail scrolls with the columns and runs on under the task.
    await page.evaluate(() => {
      localStorage.setItem(
        'throw-board-settings',
        JSON.stringify({ backlogRail: 'sticky', closedRail: 'bound' }),
      );
      // The task opens at its first width again, so the columns run on under it.
      localStorage.removeItem('throw-task-pane-width');
    });
    await page.reload();
    await expect(card(page, 'Low priority')).toBeVisible({ timeout: 30_000 });
    await assertSides(page, card(page, 'Low priority'), { stickyBacklog: true });
  });

  test('a sticky backlog opening over scrolled columns moves its fade with it, masks nothing and closes to its edge', async ({
    page,
  }) => {
    // Still a desktop board, too narrow for its columns between the strips.
    await page.setViewportSize({ width: 780, height: 800 });
    await fixture(page);
    const seam = scroller(page);
    await expect(card(page, 'Low priority')).toBeVisible();
    await expect(seam).toHaveAttribute('data-more-right', '');
    await viewport(seam).evaluate((element) => element.scrollTo({ left: 160 }));
    await expect(seam).toHaveAttribute('data-more-left', '');
    await expect.poll(() => fade(page, 'left')).toBe(1);
    await fadeStands(page, 'left', 'Backlog');

    // Every frame of the rail's spring: the fade at the rail's edge, and the scroller untouched.
    const frames = page.evaluate(
      () =>
        new Promise<
          {
            gap: number;
            mask: string;
            style: string | null;
            panel: string | null;
            strip: boolean;
          }[]
        >((resolve) => {
          const rail = document.querySelector<HTMLElement>(
            '[data-board-row] > .board-rail[data-side="start"]',
          )!;
          const fade = rail.querySelector<HTMLElement>(':scope > [data-side-fade]')!;
          const view = document.querySelector<HTMLElement>(
            '[data-seam] > [data-slot="scroll-area-viewport"]',
          )!;
          const seen: {
            gap: number;
            mask: string;
            style: string | null;
            panel: string | null;
            strip: boolean;
          }[] = [];
          const started = performance.now();
          requestAnimationFrame(function sample(now) {
            const panel = rail.querySelector('.column-head')?.parentElement;
            seen.push({
              gap: Math.abs(fade.getBoundingClientRect().left - rail.getBoundingClientRect().right),
              mask: getComputedStyle(view).maskImage,
              style: view.getAttribute('style'),
              panel: panel ? getComputedStyle(panel).opacity : null,
              strip: rail.querySelector('button.spotlight-strip') !== null,
            });
            if (now - started < 900) requestAnimationFrame(sample);
            else resolve(seen);
          });
        }),
    );
    await page.getByRole('button', { name: /^Open backlog/ }).click();
    const seen = await frames;
    const before = seen[0]!.style;
    // A headless browser may draw few frames; enough of them to have seen the spring.
    expect(seen.length).toBeGreaterThan(4);
    for (const frame of seen) {
      expect(frame.gap).toBeLessThan(1);
      expect(frame.mask).toBe('none');
      expect(frame.style).toBe(before);
      // The rail springing open reveals its cards whole: nothing fades in over them, nor does
      // the strip linger across them.
      if (frame.panel !== null) {
        expect(frame.panel).toBe('1');
        expect(frame.strip).toBe(false);
      }
    }
    expect(seen.some((frame) => frame.panel !== null)).toBe(true);
    await expect(page.getByRole('heading', { name: 'Backlog', exact: true })).toBeVisible();
    await fadeStands(page, 'left', 'Backlog');
    await expect.poll(() => fade(page, 'left')).toBe(1);

    // Closing, the cards stay whole while the rail clips them away, and the strip fades in at
    // the rail's edge at its own width once they have gone: the two are never drawn over each
    // other.
    type Closing = {
      offset: number | null;
      width: number | null;
      strip: number | null;
      panel: number | null;
    };
    const closing = page.evaluate(
      () =>
        new Promise<Closing[]>((resolve) => {
          const rail = document.querySelector<HTMLElement>(
            '[data-board-row] > .board-rail[data-side="start"]',
          )!;
          const seen: Closing[] = [];
          const started = performance.now();
          requestAnimationFrame(function sample(now) {
            const strip = rail.querySelector<HTMLElement>('button.spotlight-strip');
            const panel = rail.querySelector('.column-head')?.parentElement;
            const box = strip?.getBoundingClientRect();
            seen.push({
              offset: box ? box.left - rail.getBoundingClientRect().left : null,
              width: box ? box.width : null,
              strip: strip ? Number(getComputedStyle(strip).opacity) : null,
              panel: panel ? Number(getComputedStyle(panel).opacity) : null,
            });
            if (now - started < 1200) requestAnimationFrame(sample);
            else resolve(seen);
          });
        }),
    );
    await page.getByRole('button', { name: 'Close backlog' }).click();
    const frames2 = await closing;
    expect(frames2.length).toBeGreaterThan(4);
    for (const frame of frames2) {
      if (frame.offset !== null) expect(Math.abs(frame.offset)).toBeLessThan(1);
      if (frame.width !== null) expect(frame.width).toBeLessThan(65);
      if (frame.panel !== null) {
        expect(frame.panel).toBe(1);
        expect(frame.strip ?? 0).toBe(0);
      }
    }
    expect(frames2.some((frame) => frame.panel !== null && frame.strip !== null)).toBe(true);
    expect(frames2.at(-1)).toMatchObject({ panel: null, strip: 1 });
  });

  test('fade the workspace board at its end, the open task and its start', async ({ page }) => {
    await page.setViewportSize(ROOMY);
    await workspaceFixture(page);
    await assertSides(page, card(page, 'Bake bread'));
  });
});

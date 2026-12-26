import { fixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

type Sample = {
  width: number;
  images: string[];
  label: number;
  menu: { left: number; opacity: number };
  icon: number;
};

/**
 * Samples the rail on every frame while it springs open or shut: its width, the artwork and
 * size of each brand image, the open project's label width, and where its menu button stands
 * and how visible it is (THR-245).
 */
async function sampleToggle(page: Page) {
  await page.evaluate(() => {
    const samples: unknown[] = [];
    const scope = window as unknown as { __railSamples: unknown[]; __railStop: () => void };
    scope.__railSamples = samples;
    let running = true;
    scope.__railStop = () => {
      running = false;
    };
    const tick = () => {
      if (!running) return;
      const rail = document.querySelector<HTMLElement>('[data-rail]')!;
      const row = rail.querySelector<HTMLElement>('[data-rail-project]')!;
      const label = row.querySelector<HTMLElement>('a .rail-label')!;
      const menu = row.querySelector<HTMLElement>('button[aria-label^="Project menu"]')!;
      const icon = row.querySelector<HTMLElement>('a .rail-span > span')!;
      samples.push({
        width: rail.getBoundingClientRect().width,
        images: [...rail.querySelectorAll('img')].map((image) => {
          const box = image.getBoundingClientRect();
          return `${image.getAttribute('src')} ${Math.round(box.width)}x${Math.round(box.height)}`;
        }),
        label: label.getBoundingClientRect().width,
        menu: {
          left: menu.getBoundingClientRect().left,
          opacity: Number(getComputedStyle(menu).opacity),
        },
        icon: icon.getBoundingClientRect().right,
      });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole('button', { name: /^(Collapse|Expand) navigation$/ }).click();
  // The spring settles well within this.
  await page.waitForTimeout(1200);
  return page.evaluate(() => {
    const scope = window as unknown as { __railSamples: Sample[]; __railStop: () => void };
    scope.__railStop();
    return scope.__railSamples;
  });
}

test.describe('navigation rail', () => {
  test.beforeEach(({ isMobile }) => {
    test.skip(isMobile, 'The navigation rail is desktop only');
  });

  test('springs open and shut without swapping, re-truncating or overlapping what it shows', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await fixture(page);
    const rail = page.getByRole('complementary', { name: 'Navigation rail', exact: true });
    await expect(rail).toHaveAttribute('data-expanded', 'true');
    // Only its inner edge has a border: one on the screen's edge would narrow every row and
    // take its centre off the icon column.
    expect(
      await rail.evaluate((element) => {
        const style = getComputedStyle(element);
        return [style.borderLeftWidth, style.borderTopWidth, style.borderBottomWidth];
      }),
    ).toEqual(['0px', '0px', '0px']);

    for (const expanded of ['false', 'true']) {
      const samples = await sampleToggle(page);
      await expect(rail).toHaveAttribute('data-expanded', expanded);
      const moving = samples.filter((sample) => sample.width > 81 && sample.width < 247);
      // It springs: the page draws it between its widths.
      expect(moving.length).toBeGreaterThan(3);
      // The lockup and the mark keep their artwork and size: the lockup fades over the mark
      // rather than being swapped for it, squeezed or stretched, part way.
      expect(new Set(samples.map((sample) => sample.images.join(' | ')))).toEqual(
        new Set([
          '/favicon-mark.svg 32x32 | /wordmarks/throw-lockup-horizontal-stable-dark-micro.svg 117x32',
        ]),
      );
      // The label is laid out for the open rail and clipped, never cut shorter on the way.
      expect(new Set(samples.map((sample) => Math.round(sample.label))).size).toBe(1);
      // The project's menu button has faded before the row is too narrow for it.
      for (const sample of samples)
        if (sample.menu.left < sample.icon + 4) expect(sample.menu.opacity).toBeLessThan(0.05);
    }
    // Only the open rail names the app; the shut one has the mark alone.
    await expect(rail.getByRole('img', { name: 'Throw', exact: true })).toHaveAttribute(
      'src',
      '/wordmarks/throw-lockup-horizontal-stable-dark-micro.svg',
    );
  });

  test('snaps between its widths with reduced motion', async ({ page }) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fixture(page);
    const rail = page.getByRole('complementary', { name: 'Navigation rail', exact: true });
    for (const expanded of ['false', 'true']) {
      const samples = await sampleToggle(page);
      await expect(rail).toHaveAttribute('data-expanded', expanded);
      expect(new Set(samples.map((sample) => Math.round(sample.width)))).toEqual(
        new Set([80, 248]),
      );
    }
    await rail.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
    await expect(rail.getByRole('img', { name: 'Throw', exact: true })).toHaveAttribute(
      'src',
      '/favicon-mark.svg',
    );
  });

  test('folds the graph row away on leaving a board, so the projects glide up', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1400, height: 800 });
    await fixture(page);
    const rail = page.getByRole('complementary', { name: 'Navigation rail', exact: true });
    await expect(rail.getByRole('button', { name: 'Dependency graph' })).toBeVisible();
    // The graph row springs open once the board's data arrives, and is visible from its first
    // frames: sample only once it rests at its full height, with the projects still below it.
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            new Promise<boolean>((resolve) => {
              const graph = document.querySelector<HTMLElement>('[data-rail] [data-rail-graph]');
              const row = document.querySelector('[data-rail] [data-rail-project]');
              if (!graph || !row) return resolve(false);
              const top = row.getBoundingClientRect().top;
              requestAnimationFrame(() =>
                requestAnimationFrame(() =>
                  resolve(
                    graph.getBoundingClientRect().height >= 44 &&
                      getComputedStyle(graph).marginTop === '0px' &&
                      getComputedStyle(graph).opacity === '1' &&
                      row.getBoundingClientRect().top === top,
                  ),
                ),
              );
            }),
        ),
      )
      .toBe(true);
    // Motion places the row by the time since the glide began, so a machine that takes long over a
    // frame draws few of them, or none, between the two ends. From here time goes on by one frame
    // of a 60 Hz screen for each frame drawn, however long that takes, so every machine draws all.
    await page.evaluate(() => {
      const scope = window as unknown as { __tops: number[]; __stop: () => void };
      scope.__tops = [];
      let running = true;
      let now = performance.now();
      performance.now = () => now;
      scope.__stop = () => {
        running = false;
      };
      const tick = () => {
        if (!running) return;
        now += 1000 / 60;
        const row = document.querySelector('[data-rail] [data-rail-project]');
        if (row) scope.__tops.push(Math.round(row.getBoundingClientRect().top));
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await rail.getByRole('link', { name: 'Settings', exact: true }).click();
    // The glide takes as many frames everywhere, which a slow machine needs longer for.
    await expect(rail.locator('[data-rail-graph]')).toHaveCount(0, { timeout: APP_LOAD_TIMEOUT });
    await page.waitForTimeout(300);
    const tops = await page.evaluate(() => {
      const scope = window as unknown as { __tops: number[]; __stop: () => void };
      scope.__stop();
      return scope.__tops;
    });
    expect(tops.length).toBeGreaterThan(2);
    const first = tops[0]!;
    const last = tops.at(-1)!;
    // The row the graph took (44 px and its gap) closes up.
    expect(first - last).toBeGreaterThan(40);
    // Through frames between the two, never in one jump.
    expect(tops.filter((top) => top < first - 2 && top > last + 2).length).toBeGreaterThan(2);
  });
});

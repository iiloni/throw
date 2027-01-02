import { randomUUID } from 'node:crypto';
import { fixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows } from './helpers';
import { cutOffServer } from './server-connection';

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

/** A foldable's inner screen on its side, and turned to stand where the whole rail fits. */
const SHORT = { width: 820, height: 701 };
const TALL = { width: 820, height: 1100 };

const railOf = (page: Page) =>
  page.getByRole('complementary', { name: 'Navigation rail', exact: true });
const isShort = (page: Page) =>
  railOf(page).evaluate((element) => element.hasAttribute('data-short'));
const account = (page: Page) => railOf(page).getByRole('button', { name: /^Account: / });
const accountMenu = (page: Page) => page.getByRole('dialog', { name: 'Account', exact: true });

/** The board fixture with `count` projects in its workspace, its first one open. */
async function withProjects(page: Page, count: number) {
  const seeded = await fixture(page);
  const [workspace] = await shapeRows(page.request, 'workspaces', seeded.headers);
  for (let index = 1; index < count; index += 1) {
    const response = await page.request.post('/api/projects', {
      headers: seeded.headers,
      data: {
        id: randomUUID(),
        workspaceId: String(workspace?.id),
        name: `Project ${index}`,
        key: `P${String.fromCharCode(64 + index)}`,
        color: 'blue',
        icon: null,
        position: `b${index}`,
        statuses: (['backlog', 'active', 'done', 'cancelled'] as const).map((category) => ({
          id: randomUUID(),
          name: category,
          category,
          position: 'a0',
          isDefault: true,
        })),
      },
    });
    expect(response.status(), await response.text()).toBe(201);
  }
  await expect(railOf(page).locator('[data-rail-project]')).toHaveCount(count, {
    timeout: APP_LOAD_TIMEOUT,
  });
}

/** Answers for the server's quiet mode, as a workspace with one webhook has it. */
async function withQuietMode(page: Page, quiet: boolean) {
  await page.route(/\/api\/webhooks\/quiet-mode(\?|$)/, async (route) => {
    // The server's own answer, which carries the mark the app goes by, with another state in it.
    const response = await route.fetch();
    if (route.request().method() !== 'GET') quiet = route.request().postDataJSON().quiet;
    await route.fulfill({
      response,
      json: {
        ...(await response.json()),
        quiet,
        since: quiet ? '2027-01-01T08:00:00.000Z' : null,
        enabledWebhooks: 1,
      },
    });
  });
}

/** How many projects show in full, without scrolling. */
const projectsInSight = (page: Page) =>
  railOf(page).evaluate((rail) => {
    const rows = [...rail.querySelectorAll('[data-rail-project]')];
    const list = rows[0]!.closest(
      '[data-slot="scroll-area-viewport"], [data-radix-scroll-area-viewport]',
    );
    const box = (list ?? rows[0]!.closest('nav')!.parentElement!).getBoundingClientRect();
    return rows.filter((row) => {
      const { top, bottom } = row.getBoundingClientRect();
      return top >= box.top - 1 && bottom <= box.bottom + 1;
    }).length;
  });

/**
 * Holds the page in one state of its sync, whatever its own requests find. With a server that answers,
 * a page held offline keeps finding its way back, so a test that looks closely cuts that off first.
 */
async function holdSync(page: Page, state: Record<string, unknown>) {
  await page.evaluate(async (next) => {
    const { updateSyncStatus } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
    const scope = window as unknown as { __held: number };
    window.clearInterval(scope.__held);
    const status = {
      pending: 0,
      offline: false,
      signedOut: false,
      sharedTab: false,
      incompatibility: null,
      blocked: null,
      ...next,
    };
    updateSyncStatus(status);
    scope.__held = window.setInterval(() => updateSyncStatus(status), 5);
  }, state);
}

const box = async (locator: Locator) => (await locator.boundingBox())!;

test.describe('a short rail', () => {
  test.beforeEach(({ isMobile }) => {
    test.skip(isMobile, 'The navigation rail is desktop only');
  });

  test('folds its logo and Settings away to show more projects, and brings them back', async ({
    page,
  }) => {
    await page.setViewportSize(SHORT);
    await withQuietMode(page, true);
    await withProjects(page, 7);
    const rail = railOf(page);
    await expect.poll(() => isShort(page)).toBe(true);
    // Three with the whole rail.
    await expect.poll(() => projectsInSight(page)).toBe(5);
    // Folded for good, past the parts on their way out.
    await expect(rail.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
    for (const name of [
      'Search',
      'Switch workspace',
      'Dependency graph',
      'Quiet mode',
      'Expand navigation',
    ])
      await expect(rail.getByRole('button', { name, exact: true })).toBeVisible();
    // Quiet mode stands right over the account.
    const quiet = rail.getByRole('button', { name: 'Quiet mode', exact: true });
    await expect(quiet).toHaveAttribute('aria-pressed', 'true');
    const gap = async () => {
      const above = await box(quiet);
      return (await box(account(page))).y - above.y - above.height;
    };
    await expect.poll(gap).toBeLessThanOrEqual(3);
    for (const button of await rail.locator('a, button:not([inert])').all()) {
      const { width, height } = await box(button);
      expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    }

    // Settings is in the account's menu, with its own menu under a right click.
    await account(page).click();
    const settings = accountMenu(page).getByRole('link', { name: 'Settings', exact: true });
    await settings.click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Keyboard shortcuts' }).click();
    await expect(page).toHaveURL(/settings\/shortcuts/);
    await expect(accountMenu(page)).toHaveCount(0);
    // Away from the boards it is the same rail.
    await expect.poll(() => isShort(page)).toBe(true);

    await page.setViewportSize(TALL);
    await expect.poll(() => isShort(page)).toBe(false);
    await expect(rail.getByRole('link', { name: 'Settings', exact: true })).toBeVisible();
    await expect(quiet).toBeVisible();
  });

  test('keeps All projects pinned over the projects as they scroll', async ({ page }) => {
    await page.setViewportSize(SHORT);
    await withProjects(page, 12);
    await expect.poll(() => isShort(page)).toBe(true);
    const list = railOf(page).getByRole('navigation', { name: 'Projects', exact: true });
    const all = list.getByRole('link', { name: 'All projects', exact: true });
    const rows = list.locator('[data-rail-project]');
    // Past the parts on their way out.
    await expect(railOf(page).getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
    const before = await box(all);
    expect((await box(rows.first())).y).toBeGreaterThanOrEqual(before.y + before.height);
    await rows.nth(2).hover();
    // Firefox takes one turn of the wheel no further than a page.
    await expect(async () => {
      await page.mouse.wheel(0, 2000);
      await expect(rows.last()).toBeInViewport({ ratio: 1, timeout: 1000 });
    }).toPass();
    await expect(rows.first()).not.toBeInViewport();
    expect(await box(all)).toEqual(before);
    await all.click();
    await expect(all).toHaveAttribute('aria-current', 'page');
  });

  test('still takes a project to another place', async ({ page }) => {
    await page.setViewportSize(SHORT);
    await withProjects(page, 7);
    await expect.poll(() => projectsInSight(page)).toBe(6);
    const rows = railOf(page).locator('[data-rail-project]');
    const order = () =>
      rows.evaluateAll((all) => all.map((row) => row.getAttribute('data-rail-project')));
    const before = await order();
    const from = await box(rows.nth(5));
    const to = await box(rows.nth(1));
    await page.mouse.move(from.x + 20, from.y + 20);
    await page.mouse.down();
    await expect(page.locator('[data-rail-lifted]')).toHaveCount(1);
    await page.mouse.move(to.x + 20, to.y + 4, { steps: 16 });
    await page.mouse.up();
    await expect.poll(order).toEqual([before[0], before[5], ...before.slice(1, 5), before[6]]);
  });

  test('folds only once its projects no longer fit, and does not flip at the limit', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize(TALL);
    await withProjects(page, 5);
    const at = async (height: number) => {
      await page.setViewportSize({ width: SHORT.width, height });
      // Two frames: one for the resize to be heard of, one for what it changes.
      await page.evaluate(
        () =>
          new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(0)))),
      );
      return isShort(page);
    };
    let low = 600;
    let high = TALL.height;
    expect(await at(high)).toBe(false);
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      await at(TALL.height);
      if (await at(middle)) low = middle;
      else high = middle;
    }
    // At the last height that keeps the whole rail the projects fit, with next to nothing to spare.
    await at(TALL.height);
    expect(await at(high)).toBe(false);
    expect(await projectsInSight(page)).toBe(5);
    expect(await at(low)).toBe(true);
    expect(await at(high)).toBe(true);
    expect(await at(high + 40)).toBe(false);
    expect(await at(high)).toBe(false);
  });

  test('is drawn folded from the start, not folded in sight', async ({ page }) => {
    await page.setViewportSize(SHORT);
    await withProjects(page, 7);
    await expect.poll(() => isShort(page)).toBe(true);
    await page.addInitScript(() => {
      const scope = window as unknown as { __whole: number };
      scope.__whole = 0;
      const tick = () => {
        const rail = document.querySelector('[data-rail]');
        if (
          rail?.querySelector('[data-rail-project]') &&
          rail.querySelector('a[href$="/settings"]')
        )
          scope.__whole += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.reload();
    await expect(railOf(page).locator('[data-rail-project]')).toHaveCount(7, {
      timeout: APP_LOAD_TIMEOUT,
    });
    await page.waitForTimeout(600);
    expect(await page.evaluate(() => (window as unknown as { __whole: number }).__whole)).toBe(0);
  });
});

test.describe('notices in the rail', () => {
  test.beforeEach(({ isMobile }) => {
    test.skip(isMobile, 'The navigation rail is desktop only');
  });

  test('each keep one row, an icon in the shut rail and words in the open one', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize(SHORT);
    await withProjects(page, 7);
    await cutOffServer(page);
    const rail = railOf(page);
    const notice = rail.locator('[data-rail-notice]');
    const states: [string, Record<string, unknown>][] = [
      ['Offline · 3 unsaved', { offline: true, pending: 3 }],
      ['Offline · use the other tab · 3 unsaved', { offline: true, sharedTab: true, pending: 3 }],
      ['Saving…', { pending: 3 }],
      ['Update the server to sync · 3 unsaved', { incompatibility: 'server-too-old', pending: 3 }],
      ['Signed out · 3 unsaved', { signedOut: true, pending: 3 }],
      ['Blocked · 3 unsaved', { blocked: { id: 'x', label: 'Task “Bake rye”' }, pending: 3 }],
    ];
    const column = await box(rail.getByRole('link', { name: 'All projects' }).locator('svg'));
    const places: { y: number; height: number }[] = [];
    for (const open of [false, true]) {
      if (open) await rail.getByRole('button', { name: 'Expand navigation' }).click();
      for (const [text, state] of states) {
        await holdSync(page, state);
        await expect(notice.getByRole('status')).toHaveText(text);
        const button = notice.getByRole('button');
        const { y, height } = await box(button);
        places.push({ y, height });
        // Asked again, as the last state's icon may be on its way out.
        await expect
          .poll(async () => {
            const icon = button.locator('svg');
            return Math.round(await icon.evaluate((svg) => svg.getBoundingClientRect().x));
          })
          .toBe(Math.round(column.x));
        // Nothing of the words is cut off where they show, give or take a rounded pixel.
        if (open)
          await expect
            .poll(() =>
              button
                .locator('.rail-label > span')
                .first()
                .evaluate(
                  (words) =>
                    words.clientWidth > 0 &&
                    words.scrollWidth <= words.clientWidth + 1 &&
                    words.scrollHeight <= words.clientHeight + 1,
                ),
            )
            .toBe(true);
      }
    }
    expect(new Set(places.map(({ y, height }) => `${y} ${height}`)).size).toBe(1);
    expect(places[0]!.height).toBe(44);
  });

  test('say on a press in the shut rail what they are about, and sign in again', async ({
    page,
  }) => {
    await page.setViewportSize(SHORT);
    await fixture(page);
    const rail = railOf(page);
    await holdSync(page, { offline: true, pending: 1 });
    await rail.getByRole('button', { name: 'Offline · 1 unsaved' }).click();
    await expect(page.getByRole('dialog', { name: 'Offline · 1 unsaved' })).toContainText(
      'kept on this device',
    );
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await holdSync(page, { signedOut: true });
    await rail.getByRole('button', { name: 'Signed out', exact: true }).click();
    await page.getByRole('button', { name: 'Sign in again', exact: true }).click();
    await expect(page).toHaveURL(/\/login/, { timeout: APP_LOAD_TIMEOUT });
  });
});

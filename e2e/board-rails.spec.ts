import { card, carry, fixture, settled, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';

/** The desktop backlog and closed rails: Catch's masonry, its springs, and the rails' edges. */
test.describe('desktop rails', () => {
  test.skip(({ isMobile }) => isMobile, 'The rails are the desktop board’s');

  const rail = (page: Page, name: 'Backlog' | 'Closed') =>
    page.getByRole('complementary', { name, exact: true });

  async function openBacklog(page: Page) {
    const opener = page.getByRole('button', { name: /^Open backlog,/ });
    if (await opener.count()) await opener.click();
    await expect(
      rail(page, 'Backlog').getByRole('region', { name: 'Backlog tasks' }),
    ).toBeVisible();
  }

  const widthOf = (target: Locator) => target.evaluate((element) => element.clientWidth);

  /**
   * A rail's width once it has held still for 300 ms of painted frames. A gallery's cards are
   * laid out for its resting width at once and stand still while it springs open, so they
   * settle before it does; a row that changes under a rail still springing re-aims that spring
   * rather than being followed exactly.
   */
  const restingWidth = (target: Locator) =>
    target.evaluate(
      (element) =>
        new Promise<number>((resolve, reject) => {
          const started = performance.now();
          let still = started;
          let last = Number.NaN;
          const tick = (now: number) => {
            const width = element.getBoundingClientRect().width;
            if (width !== last) still = now;
            last = width;
            if (now - still >= 300) resolve(element.clientWidth);
            else if (now - started > 10_000) reject(new Error('The rail never came to rest'));
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
    );

  /**
   * Starts recording the backlog's width, the room its row leaves it beside the closed strip
   * and the gaps either side, and the right edge of its Close button, as each frame is drawn;
   * the function returned stops and returns them. They are read in a ResizeObserver made after
   * the board's: the board sets the rail's width from the row in its own observer, which runs
   * only as a frame is drawn, so a read between frames (a timer after one) can find the row
   * already moved by work done since and the rail not yet caught up, though no frame ever shows
   * them apart. A rail whose start moves with its row (beside the docked search) would show its
   * end, and the header anchored there, shifted by that gap.
   */
  async function recordDrawnWidths(page: Page) {
    await page.evaluate(() => {
      const aside = document.querySelector<HTMLElement>('aside[data-origin="backlog"]')!;
      const row = aside.parentElement!;
      const close = aside.querySelector<HTMLElement>('button[aria-label="Close backlog"]')!;
      const drawn: { width: number; room: number; headerRight: number }[] = [];
      const observer = new ResizeObserver(() =>
        drawn.push({
          width: aside.getBoundingClientRect().width,
          room: row.getBoundingClientRect().width - 64 - 40,
          headerRight: close.getBoundingClientRect().right,
        }),
      );
      observer.observe(row);
      observer.observe(aside);
      Object.assign(window, { drawnWidths: { drawn, observer } });
    });
    return () =>
      page.evaluate(() => {
        const { drawn, observer } = (
          window as unknown as {
            drawnWidths: {
              drawn: { width: number; room: number; headerRight: number }[];
              observer: ResizeObserver;
            };
          }
        ).drawnWidths;
        observer.disconnect();
        return drawn;
      });
  }

  /** Closes a rail to its strip, once it has opened and the strip it leaves has settled. */
  async function closeRail(page: Page, name: 'Backlog' | 'Closed') {
    // Clicked while the opening rail still clips it, the button is first scrolled into view,
    // which leaves the rail's content shifted sideways. The rail opening the rest of the way
    // then shifts it back under the pointer between press and release, which lands on the
    // button beside it, and the click on neither.
    const close = rail(page, name).getByRole('button', { name: `Close ${name.toLowerCase()}` });
    await expect(close).toBeInViewport({ ratio: 1 });
    await close.click();
    // The spring closing it dips about a pixel and a half past the strip before it settles, and
    // a rounded width reads 64 on its way down, so only a rail that has come to rest has closed.
    await expect.poll(() => restingWidth(rail(page, name))).toBe(64);
  }

  const closeBacklog = (page: Page) => closeRail(page, 'Backlog');

  /**
   * Waits, in the page, until every rearranging place has sat unshifted and still, with no copy
   * in flight, for 300 ms of painted frames.
   */
  const boardAtRest = (page: Page) =>
    page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const started = performance.now();
          let quiet = started;
          let last = '';
          const tick = (now: number) => {
            const places = [...document.querySelectorAll<HTMLElement>('[data-rearrange]')];
            const moving =
              document.querySelector('[data-rearrange-copy]') !== null ||
              places.some(
                (element) =>
                  element.style.translate || element.style.clipPath || element.style.zIndex,
              );
            const layout = places
              .map((element) => {
                const box = element.getBoundingClientRect();
                return `${element.dataset.rearrange}:${box.left.toFixed(1)},${box.top.toFixed(1)}`;
              })
              .join('|');
            if (moving || layout !== last) quiet = now;
            last = layout;
            if (now - quiet >= 300) resolve();
            else if (now - started > 15_000) reject(new Error('The board never came to rest'));
            else requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        }),
    );

  test('closing the backlog the first time carries the active columns without their cards jumping', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page);
    // Wide enough, the board loads with the backlog open, and its first close is the one that
    // turns the rail from resting to springing.
    await expect(
      rail(page, 'Backlog').getByRole('button', { name: 'Close backlog' }),
    ).toBeVisible();
    // Every active card first: tasks can reach the board in more than one sync commit, and
    // one landing while the rail closes rightly springs the zones and button below it.
    const build = page.getByRole('region', { name: 'Build', exact: true });
    await expect(build.getByRole('article')).toHaveCount(4);
    await expect(
      page.getByRole('region', { name: 'Review', exact: true }).getByRole('article'),
    ).toHaveCount(1);
    await expect(
      rail(page, 'Backlog').getByRole('region', { name: 'Backlog tasks' }).getByRole('article'),
    ).toHaveCount(2);
    await settled(card(page, 'Low priority'));
    // Then the whole board at rest: a card or field that landed late leaves other columns'
    // places (a Review add button, say) springing home for a while after one card stands still,
    // and the record below would take that settle for the close's.
    await boardAtRest(page);
    await page.evaluate(() => {
      const record = { shifted: [] as string[], drift: 0 };
      Object.assign(window, { railClose: record });
      const build = document.querySelector<HTMLElement>('[data-drop-list^="status:"]')!;
      const first = build.querySelector<HTMLElement>('[data-rearrange-card]')!;
      const offset = () => first.getBoundingClientRect().left - build.getBoundingClientRect().left;
      const resting = offset();
      const tick = () => {
        for (const element of document.querySelectorAll<HTMLElement>('[data-rearrange]')) {
          const key = element.dataset.rearrange ?? '';
          if (element.style.translate && !record.shifted.includes(key)) record.shifted.push(key);
        }
        record.drift = Math.max(record.drift, Math.abs(offset() - resting));
        requestAnimationFrame(tick);
      };
      tick();
    });
    const before = (await build.boundingBox())!.x;
    await closeBacklog(page);
    // The columns moved over to where the rail was…
    await expect.poll(async () => (await build.boundingBox())!.x).toBeLessThan(before - 100);
    // …and took their cards, headers and buttons with them, rather than leaving them behind
    // to spring back across.
    const record = await page.evaluate(
      () => (window as unknown as { railClose: { shifted: string[]; drift: number } }).railClose,
    );
    expect(record.shifted).toEqual([]);
    expect(record.drift).toBeLessThan(1);
  });

  test('a closed backlog stays a strip on another project and the workspace board', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await workspaceFixture(page);
    const nav = page.getByRole('complementary', { name: 'Navigation rail' });
    const go = async (name: string, column: string) => {
      await nav.getByRole('link', { name, exact: true }).click();
      await expect(page.getByRole('region', { name: column, exact: true })).toBeVisible();
    };
    await go('Kitchen', 'Tasting');
    // Wide enough, the first board of the load opens its backlog.
    await closeBacklog(page);

    // Every frame from here on draws the backlog as its strip: it neither opens nor springs.
    await page.evaluate(() => {
      const widths = new Set<number>();
      const tick = () => {
        const aside = document.querySelector('aside[data-origin="backlog"]');
        if (aside) widths.add(Math.round(aside.getBoundingClientRect().width));
        requestAnimationFrame(tick);
      };
      tick();
      Object.assign(window, { backlogWidths: widths });
    });
    const strip = page.getByRole('button', { name: /^Open backlog,/ });
    await go('Garden', 'Doing');
    await expect(strip).toBeVisible();
    // The workspace board's categories differ across these projects, so it draws no rails of
    // its own, but going through it keeps them for the next project board.
    await page.getByRole('link', { name: 'All projects', exact: true }).click();
    await expect(page.getByRole('article', { name: /Simmer stock$/ })).toBeVisible();
    await go('Kitchen', 'Tasting');
    await expect(strip).toBeVisible();
    const widths = await page.evaluate(() => [
      ...(window as unknown as { backlogWidths: Set<number> }).backlogWidths,
    ]);
    expect(widths).toEqual([64]);
  });

  test('the closed gallery reads newest first across the top row', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    for (const title of ['Closed one', 'Closed two', 'Closed three', 'Closed four'])
      await board.add(title, 'Done');
    const closed = rail(page, 'Closed');
    await page.getByRole('button', { name: /^Open closed,/ }).click();
    await closed.getByRole('button', { name: 'Open as a gallery' }).click();
    const newest = await settled(card(page, 'Closed four'));
    await settled(card(page, 'Closed one'));
    const boxes = await Promise.all(
      ['Closed four', 'Closed three', 'Closed two'].map(
        async (title) => (await card(page, title).boundingBox())!,
      ),
    );
    // Masonry fills the top row first, left to right, instead of running down a column.
    expect(new Set(boxes.map((box) => Math.round(box.y))).size).toBe(1);
    expect(boxes[0]!.x).toBeLessThan(boxes[1]!.x);
    expect(boxes[1]!.x).toBeLessThan(boxes[2]!.x);
    expect((await newest.boundingBox())!.y).toBeLessThan(
      (await card(page, 'Closed one').boundingBox())!.y + 1,
    );
  });

  test('opening the gallery fans the same cards out, and closing gathers them back', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    for (const [title, position] of [
      ['Fan one', 'a1'],
      ['Fan two', 'a2'],
      ['Fan three', 'a3'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    await openBacklog(page);
    const backlog = rail(page, 'Backlog');
    const two = await settled(card(page, 'Fan two'));
    const before = (await two.boundingBox())!;
    const node = await two.elementHandle();
    // Sampled in the page on every frame from before the click, so no round trip to the test
    // can outlast the spring.
    await node!.evaluate((element) => {
      const samples: number[] = [];
      let frame = 0;
      const tick = () => {
        samples.push(element.getBoundingClientRect().x);
        frame = requestAnimationFrame(tick);
      };
      tick();
      Object.assign(window, { fanSamples: { samples, stop: () => cancelAnimationFrame(frame) } });
    });
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    const after = (await (await settled(two)).boundingBox())!;
    // The card springs from its place in the column to the second column: some frame lies
    // between the two, and it is the same element all the way.
    const samples = await page.evaluate(() => {
      const fan = (window as unknown as { fanSamples: { samples: number[]; stop: () => void } })
        .fanSamples;
      fan.stop();
      return fan.samples;
    });
    expect(after.x).toBeGreaterThan(before.x + 100);
    expect(Math.round(after.y)).toBe(Math.round((await card(page, 'Fan one').boundingBox())!.y));
    expect(samples.some((x) => x > before.x + 4 && x < after.x - 4)).toBe(true);
    expect(await node!.evaluate((element) => element.isConnected)).toBe(true);
    await backlog.getByRole('button', { name: 'Back to a column' }).click();
    await expect.poll(async () => (await two.boundingBox())!.x).toBeCloseTo(before.x, 0);
    expect(await node!.evaluate((element) => element.isConnected)).toBe(true);
  });

  test('the backlog’s single column parts for a held card and places it where it is dropped', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    for (const [title, position] of [
      ['Column one', 'a1'],
      ['Column two', 'a2'],
      ['Column three', 'a3'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    await openBacklog(page);
    const list = rail(page, 'Backlog').getByRole('region', { name: 'Backlog tasks' });
    const one = (await (await settled(card(page, 'Column one'))).boundingBox())!;
    await carry(page, card(page, 'Column three'), [{ x: one.x + one.width / 2, y: one.y + 8 }], {
      drop: false,
    });
    // A gap opens at the top and the first card moves down to make room for it.
    await expect(list.locator('[data-gap]')).toHaveCount(1);
    await expect
      .poll(async () => (await card(page, 'Column one').boundingBox())!.y)
      .toBeGreaterThan(one.y + 40);
    await page.mouse.up();
    const order = () =>
      list
        .getByRole('article')
        .evaluateAll((cards) =>
          cards.map((item) => item.getAttribute('aria-label')?.replace(/^\S+ /, '')),
        );
    await expect.poll(order).toEqual(['Column three', 'Column one', 'Column two']);
    await expect
      .poll(async () => {
        const [three, first] = await Promise.all(
          ['Column three', 'Column one'].map((title) =>
            taskRow(page, board.headers, board.ids[title]!),
          ),
        );
        return String(three?.position) < String(first?.position);
      })
      .toBe(true);
  });

  test('a rail’s edge drags it wider, snaps to a strip or the gallery, and is remembered', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    for (const [title, position] of [
      ['Wide one', 'a1'],
      ['Wide two', 'a2'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    await openBacklog(page);
    const backlog = rail(page, 'Backlog');
    const handle = backlog.getByRole('separator', { name: 'Resize backlog' });
    const start = await widthOf(backlog);
    expect(start).toBe(304);
    const grip = (await handle.boundingBox())!;
    const y = grip.y + grip.height / 2;
    const x = grip.x + grip.width / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 150, y, { steps: 6 });
    // The rail follows the pointer exactly while the edge is held.
    await expect.poll(() => widthOf(backlog)).toBe(start + 150);
    await page.mouse.move(x + 300, y, { steps: 6 });
    await expect.poll(() => widthOf(backlog)).toBe(start + 300);
    await page.mouse.up();
    // Wide enough for two columns, so the cards stand side by side.
    await settled(card(page, 'Wide two'));
    const [one, two] = await Promise.all(
      ['Wide one', 'Wide two'].map(async (title) => (await card(page, title).boundingBox())!),
    );
    expect(Math.round(one!.y)).toBe(Math.round(two!.y));
    expect(two!.x).toBeGreaterThan(one!.x + 200);
    // The columns stay beside it.
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();

    // The width is kept on the device.
    await page.reload();
    await expect.poll(() => widthOf(rail(page, 'Backlog'))).toBe(start + 300);

    // The keys walk the width too, and End steps on to the gallery.
    await handle.focus();
    await page.keyboard.press('ArrowLeft');
    await expect.poll(() => widthOf(backlog)).toBe(start + 300 - 32);
    await page.keyboard.press('End');
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toHaveCount(0);
    // A gallery has no edge: the focus moves to the toggle that takes it back.
    await expect(handle).toHaveCount(0);
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeFocused();
    // The toggle still restores the remembered panel.
    await backlog.getByRole('button', { name: 'Back to a column' }).click();
    await expect.poll(() => widthOf(backlog)).toBe(start + 300 - 32);

    // Dragged most of the way shut, it snaps to its strip when let go.
    const shut = (await handle.boundingBox())!;
    await page.mouse.move(shut.x + shut.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(shut.x - 500, y, { steps: 8 });
    await page.mouse.up();
    await expect(page.getByRole('button', { name: /^Open backlog,/ })).toBeVisible();
    await expect.poll(() => widthOf(backlog)).toBe(64);
  });

  test('holding a rail’s strip opens it straight into the gallery, and a click into a column', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page, true);
    const backlog = rail(page, 'Backlog');
    const closed = rail(page, 'Closed');
    const strip = (name: 'backlog' | 'closed') =>
      page.getByRole('button', { name: new RegExp(`^Open ${name},`) });
    // A wide window opens the backlog as a column; both rails start from their strips here.
    await closeBacklog(page);

    /**
     * Presses a strip for `hold` ms, and on until `opened` shows when it is given: the page
     * times the hold, and a long task there can hold its timer back past the release, which as
     * input runs ahead of it and makes the press a click.
     */
    async function press(
      name: 'backlog' | 'closed',
      hold: number,
      { drift = 0, opened }: { drift?: number; opened?: Locator } = {},
    ) {
      // A closing rail's strip is as wide as the rail still is.
      const box = (await (await settled(strip(name))).boundingBox())!;
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 3;
      await page.mouse.move(x, y);
      await page.mouse.down();
      if (drift) await page.mouse.move(x + drift, y, { steps: 4 });
      await page.waitForTimeout(hold);
      if (opened) await expect(opened).toBeVisible();
      await page.mouse.up();
    }

    for (const [name, zone, other] of [
      ['backlog', backlog, closed],
      ['closed', closed, backlog],
    ] as const) {
      const otherName = name === 'backlog' ? 'closed' : 'backlog';
      const title = name === 'backlog' ? 'Backlog' : 'Closed';
      // The other rail stands open as a column, to see the gallery send it back to its strip.
      await strip(otherName).click();
      await expect(other.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();

      // Let go early: a click, which opens a column.
      await press(name, 120);
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
      await closeRail(page, title);

      // Moved off the strip while held: nothing opens, however long it is held.
      await press(name, 700, { drift: name === 'backlog' ? 80 : -80 });
      await page.waitForTimeout(300);
      await expect(strip(name)).toBeVisible();
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toHaveCount(0);

      // Held: the gallery, which letting go does not take back to a column.
      const gallery = zone.getByRole('button', { name: 'Back to a column' });
      await press(name, 700, { opened: gallery });
      await expect(strip(otherName)).toBeVisible();
      await page.waitForTimeout(300);
      await expect(gallery).toBeVisible();
      await closeRail(page, title);
      await expect(strip(name)).toBeVisible();
    }

    // The keyboard still opens a column.
    await strip('backlog').focus();
    await page.keyboard.press('Enter');
    await expect(backlog.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
  });

  test('an edge dragged out snaps to the gallery, which has no edge of its own', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page, true);
    for (const [name, opener, outward] of [
      ['Backlog', /^Open backlog,/, 1],
      ['Closed', /^Open closed,/, -1],
    ] as const) {
      const open = page.getByRole('button', { name: opener });
      if (await open.count()) await open.click();
      const zone = rail(page, name);
      const handle = zone.getByRole('separator', { name: `Resize ${name.toLowerCase()}` });
      // Settled open, so the grip is where the pointer goes down.
      await expect.poll(() => widthOf(zone)).toBe(304);
      const grip = (await handle.boundingBox())!;
      const y = grip.y + grip.height / 2;
      const x = grip.x + grip.width / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      // Out to the window's far side, past the gallery's snap but still inside the window.
      await page.mouse.move(outward > 0 ? 1430 : 10, y, { steps: 10 });
      // Still a panel following the pointer, and still holding its edge, until let go.
      await expect(handle).toBeVisible();
      await page.mouse.up();
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await expect(handle).toHaveCount(0);
      const full = await widthOf(zone);
      // Let go, the gallery no longer follows the pointer.
      await page.mouse.move(x, y, { steps: 4 });
      await expect.poll(() => widthOf(zone)).toBe(full);
      // The header takes it back to a column, whose edge returns.
      await zone.getByRole('button', { name: 'Back to a column' }).click();
      await expect(handle).toBeVisible();
      await zone.getByRole('button', { name: `Close ${name.toLowerCase()}` }).click();
      await expect(handle).toHaveCount(0);
    }
  });

  test('a task opened over a gallery narrows it without springing back and forth', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    const board = await fixture(page, true);
    for (const [title, position] of [
      ['Pane one', 'a1'],
      ['Pane two', 'a2'],
      ['Pane three', 'a3'],
      ['Pane four', 'a4'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    await openBacklog(page);
    const backlog = rail(page, 'Backlog');
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    await settled(card(page, 'Pane four'));
    const wide = await restingWidth(backlog);
    const drawnWidths = await recordDrawnWidths(page);
    // Every frame of the pane opening: the gallery's width and its last card's place. Sampling
    // runs until the gallery has narrowed and it and its cards have held still for a while,
    // however long a loaded host takes to open the pane, with a ceiling that leaves a failure to
    // narrow to the checks.
    const frames = page.evaluate(
      (wide) =>
        new Promise<{ width: number; card: number }[]>((resolve) => {
          const aside = document.querySelector<HTMLElement>('aside[data-origin="backlog"]')!;
          const last = [...aside.querySelectorAll<HTMLElement>('[data-slot]')].at(-1)!;
          const seen: { width: number; card: number }[] = [];
          const started = performance.now();
          let still = started;
          // Read once each frame has been laid out and drawn, not part way through one.
          const sample = () =>
            setTimeout(() => {
              const now = performance.now();
              const frame = {
                width: aside.getBoundingClientRect().width,
                card: last.getBoundingClientRect().left,
              };
              const previous = seen.at(-1);
              seen.push(frame);
              if (
                !previous ||
                frame.width >= wide - 200 ||
                Math.abs(frame.width - previous.width) > 0.5 ||
                Math.abs(frame.card - previous.card) > 0.5
              )
                still = now;
              if (now - still < 300 && now - started < 10_000) requestAnimationFrame(sample);
              else resolve(seen);
            });
          requestAnimationFrame(sample);
        }),
      wide,
    );
    await card(page, 'Pane one').click();
    const seen = await frames;
    const drawn = await drawnWidths();
    await expect(page.getByRole('region', { name: 'Task', exact: true })).toBeVisible();
    const narrow = seen.at(-1)!.width;
    expect(narrow).toBeLessThan(wide - 200);
    // It narrows with the pane, frame by frame, rather than chasing it with a spring re-aimed
    // every frame, which lagged behind the pane and then bounced past where it ends up.
    expect(drawn.length).toBeGreaterThan(1);
    for (const frame of drawn) expect(Math.abs(frame.width - frame.room)).toBeLessThan(1);
    for (let index = 1; index < drawn.length; index++)
      expect(drawn[index]!.width).toBeLessThanOrEqual(drawn[index - 1]!.width + 0.5);
    // The cards are laid out once for the narrower gallery, as Catch's are beside a note, so
    // each springs one way to its new place instead of being re-aimed on every frame.
    const moves = seen.map((frame) => frame.card);
    const direction = Math.sign(moves.at(-1)! - moves[0]!);
    // A spring's own bounce turns back by a pixel or two; a re-aimed layout turned back by a
    // column.
    let back = 0;
    for (let index = 1; index < moves.length; index++)
      back += Math.max(0, (moves[index - 1]! - moves[index]!) * direction);
    expect(back).toBeLessThan(8);
    // The cards follow: still side by side in the narrower gallery once the pane is open.
    const [one, two] = await Promise.all(
      ['Pane one', 'Pane two'].map(
        async (title) => (await (await settled(card(page, title))).boundingBox())!,
      ),
    );
    expect(Math.round(one!.y)).toBe(Math.round(two!.y));
  });

  test('toggling the docked search sidebar over a gallery reflows the masonry once instead of on every frame', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1920, height: 1080 });
    const board = await fixture(page, true);
    for (const [title, position] of [
      ['Sidebar one', 'a1'],
      ['Sidebar two', 'a2'],
      ['Sidebar three', 'a3'],
      ['Sidebar four', 'a4'],
      ['Sidebar five', 'a5'],
      ['Sidebar six', 'a6'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    await openBacklog(page);
    const backlog = rail(page, 'Backlog');
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    await settled(card(page, 'Sidebar five'));
    const wide = await restingWidth(backlog);
    const [firstBefore, fifthBefore] = await Promise.all(
      ['Sidebar one', 'Sidebar five'].map(
        async (title) => (await card(page, title).boundingBox())!,
      ),
    );
    expect(Math.round(firstBefore!.y)).toBe(Math.round(fifthBefore!.y));

    const sampleMotion = (opening: boolean) =>
      page.evaluate(
        (opening) =>
          new Promise<{ width: number; masonry: string; cardX: number }[]>((resolve) => {
            const aside = document.querySelector<HTMLElement>('aside[data-origin="backlog"]')!;
            const grid = aside.querySelector<HTMLElement>('[data-masonry]')!;
            // Fifth card moves between row 1 (5 columns) and row 2 (4 columns) on sidebar toggle.
            const fifth = aside.querySelectorAll<HTMLElement>('[data-slot]')[4]!;
            const seen: { width: number; masonry: string; cardX: number }[] = [];
            const started = performance.now();
            let still = started;
            // Every frame until the sidebar has slid all the way (open to its own width, or
            // closed and gone) and the gallery and card have held still for a while, however
            // long a loaded host takes, with a ceiling that leaves a failure to the checks. Its
            // spring rests a pixel or so short of closed until it is removed.
            const sample = () =>
              setTimeout(() => {
                const now = performance.now();
                const frame = {
                  width: aside.getBoundingClientRect().width,
                  masonry: grid.getAttribute('data-masonry') ?? '',
                  cardX: fifth.getBoundingClientRect().left - grid.getBoundingClientRect().left,
                };
                const previous = seen.at(-1);
                seen.push(frame);
                const search = document.querySelector<HTMLElement>('search[data-docked]');
                const slid = opening
                  ? search !== null &&
                    search.parentElement!.getBoundingClientRect().width >=
                      search.getBoundingClientRect().width - 0.5
                  : search === null;
                if (
                  !previous ||
                  !slid ||
                  Math.abs(frame.width - previous.width) > 0.5 ||
                  Math.abs(frame.cardX - previous.cardX) > 0.5
                )
                  still = now;
                if (now - still < 300 && now - started < 10_000) requestAnimationFrame(sample);
                else resolve(seen);
              });
            requestAnimationFrame(sample);
          }),
        opening,
      );

    // Open the docked search sidebar while the backlog gallery is expanded.
    let drawnWidths = await recordDrawnWidths(page);
    const expandFrames = sampleMotion(true);
    await page.keyboard.press('ControlOrMeta+k');
    const expanded = await expandFrames;
    let drawn = await drawnWidths();
    await expect(
      page.getByRole('search', { name: 'Search the board', exact: true }),
    ).toHaveAttribute('data-docked', '');

    const narrow = expanded.at(-1)!.width;
    expect(narrow).toBeLessThan(wide - 300);
    // The rail follows the row frame-by-frame while the sidebar slides in.
    expect(drawn.length).toBeGreaterThan(1);
    for (const frame of drawn) expect(Math.abs(frame.width - frame.room)).toBeLessThan(1);
    // Masonry computes once for the resting width instead of recomputing on every animation frame.
    const expandLayouts = new Set(expanded.map((frame) => frame.masonry));
    expect(expandLayouts.size).toBeLessThanOrEqual(2);
    // The backlog header actions stay anchored at the rail's stationary right edge on every
    // drawn frame (read as drawn: between frames the rail's start has moved with the sidebar
    // before its width catches up).
    const expandHeaderRights = drawn.map((frame) => frame.headerRight);
    expect(Math.max(...expandHeaderRights) - Math.min(...expandHeaderRights)).toBeLessThan(4);
    // The reflowing card springs cleanly to its new slot without oscillating across intermediate layouts.
    const expandMoves = expanded.map((frame) => frame.cardX);
    const expandDir = Math.sign(expandMoves.at(-1)! - expandMoves[0]!);
    let expandBack = 0;
    for (let i = 1; i < expandMoves.length; i++)
      expandBack += Math.max(0, (expandMoves[i - 1]! - expandMoves[i]!) * expandDir);
    expect(expandBack).toBeLessThan(16);
    const [firstNarrow, fifthNarrow] = await Promise.all(
      ['Sidebar one', 'Sidebar five'].map(
        async (title) => (await (await settled(card(page, title))).boundingBox())!,
      ),
    );
    expect(fifthNarrow!.y).toBeGreaterThan(firstNarrow!.y + 40);

    // Collapse the docked search sidebar and verify the reverse transition.
    drawnWidths = await recordDrawnWidths(page);
    const collapseFrames = sampleMotion(false);
    await page.keyboard.press('Escape');
    const collapsed = await collapseFrames;
    drawn = await drawnWidths();
    await expect(page.getByRole('search', { name: 'Search the board', exact: true })).toHaveCount(
      0,
    );

    expect(collapsed.at(-1)!.width).toBeCloseTo(wide, 0);
    expect(drawn.length).toBeGreaterThan(1);
    for (const frame of drawn) expect(Math.abs(frame.width - frame.room)).toBeLessThan(1);
    const collapseLayouts = new Set(collapsed.map((frame) => frame.masonry));
    expect(collapseLayouts.size).toBeLessThanOrEqual(2);
    const collapseHeaderRights = drawn.map((frame) => frame.headerRight);
    expect(Math.max(...collapseHeaderRights) - Math.min(...collapseHeaderRights)).toBeLessThan(4);
    const collapseMoves = collapsed.map((frame) => frame.cardX);
    const collapseDir = Math.sign(collapseMoves.at(-1)! - collapseMoves[0]!);
    let collapseBack = 0;
    for (let i = 1; i < collapseMoves.length; i++)
      collapseBack += Math.max(0, (collapseMoves[i - 1]! - collapseMoves[i]!) * collapseDir);
    expect(collapseBack).toBeLessThan(16);

    // The fifth card returns to the top row once the sidebar finishes closing.
    const settledBoxes = await Promise.all(
      ['Sidebar one', 'Sidebar five'].map(
        async (title) => (await (await settled(card(page, title))).boundingBox())!,
      ),
    );
    expect(Math.round(settledBoxes[0]!.y)).toBe(Math.round(settledBoxes[1]!.y));
  });

  test('pressing Escape in full gallery returns Backlog and Closed to their previous state', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fixture(page, true);
    const backlog = rail(page, 'Backlog');
    const closed = rail(page, 'Closed');
    const strip = (name: 'backlog' | 'closed') =>
      page.getByRole('button', { name: new RegExp(`^Open ${name},`) });

    async function longPressStrip(name: 'backlog' | 'closed') {
      const box = (await (await settled(strip(name))).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
      await page.mouse.down();
      await page.waitForTimeout(700);
      await page.mouse.up();
      // Off the rail: left where it pressed, the mouse would be resting on the backlog's strip
      // once Escape brings it back, and a second later it would peek open.
      const nav = page.getByRole('complementary', { name: 'Navigation rail' });
      const side = (await nav.boundingBox())!;
      await page.mouse.move(side.x + side.width / 2, side.y + side.height / 2);
    }

    for (const [name, zone] of [
      ['backlog', backlog],
      ['closed', closed],
    ] as const) {
      // Ensure the rail starts in its panel state.
      if (await strip(name).count()) await strip(name).click();
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();

      // panel -> full (button) -> Escape -> panel
      await zone.getByRole('button', { name: 'Open as a gallery' }).click();
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Build', exact: true })).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeFocused();
      await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();

      // panel -> full (keyboard edge walk End) -> Escape -> panel
      const handle = zone.getByRole('separator', { name: `Resize ${name}` });
      await expect(handle).toBeVisible();
      await handle.focus();
      await page.keyboard.press('End');
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeFocused();
      // Keyboard focus on the toggle opens its tooltip, which consumes the first Escape before
      // the next Escape collapses the gallery back to its panel.
      await expect(page.getByRole('tooltip', { name: 'Back to a column' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByRole('tooltip', { name: 'Back to a column' })).toHaveCount(0);
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeFocused();

      // strip -> long-press full -> Escape -> strip
      await zone.getByRole('button', { name: `Close ${name}` }).click();
      await expect(strip(name)).toBeVisible();
      await longPressStrip(name);
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(strip(name)).toBeVisible();
      await expect(strip(name)).toBeFocused();
      await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();

      // Header button from a strip-opened gallery still goes back to a column, and re-entering
      // gallery from that column remembers 'panel' for Escape.
      await longPressStrip(name);
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await zone.getByRole('button', { name: 'Back to a column' }).click();
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
      await zone.getByRole('button', { name: 'Open as a gallery' }).click();
      await expect(zone.getByRole('button', { name: 'Back to a column' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(zone.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();

      // Leave this rail closed before testing the other one.
      await zone.getByRole('button', { name: `Close ${name}` }).click();
      await expect(strip(name)).toBeVisible();
    }
  });

  test('Escape in full gallery dismisses task pane, selection and search before collapsing', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    await board.add('Gallery task', 'Ideas', 3, 'a1');
    await openBacklog(page);
    const backlog = rail(page, 'Backlog');

    // Open a task from inside the full gallery: first Escape closes the task, second collapses.
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();
    await (await settled(card(page, 'Gallery task'))).click();
    await expect(page.getByRole('region', { name: 'Task', exact: true })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByRole('region', { name: 'Task', exact: true })).toHaveCount(0);
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(backlog.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Build', exact: true })).toBeVisible();

    // Select a card inside the full gallery: first Escape clears selection, second collapses.
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();
    await (await settled(card(page, 'Gallery task'))).click({ button: 'right' });
    await expect(page.getByText('1 selected')).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(page.getByText('1 selected')).toHaveCount(0);
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(backlog.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();

    // Open board search inside the full gallery: first Escape closes search, second collapses.
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();
    // Search restores focus to its opener. Start from the board so the toggle's tooltip
    // cannot take Escape after search closes.
    const boardContent = page.locator('#main-content');
    await boardContent.focus();
    await page.keyboard.press('ControlOrMeta+k');
    const search = page.getByRole('search', { name: 'Search the board', exact: true });
    await expect(search.getByRole('searchbox', { name: 'Search tasks' })).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(search).toHaveCount(0);
    await expect(backlog.getByRole('button', { name: 'Back to a column' })).toBeVisible();
    await expect(boardContent).toBeFocused();

    await page.keyboard.press('Escape');
    await expect(backlog.getByRole('button', { name: 'Open as a gallery' })).toBeVisible();
  });

  test('a mouse resting on the backlog strip peeks it open over the columns, until it leaves or is used', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    await board.add('Peeked idea', 'Ideas');
    await board.add('Being built', 'Build');
    const backlog = rail(page, 'Backlog');
    // A wide window opens the backlog as a column; the peek is a strip's.
    await closeBacklog(page);
    const strip = page.getByRole('button', { name: /^Open backlog,/ });
    const column = await settled(card(page, 'Being built'));
    const columnX = (await column.boundingBox())!.x;
    const box = (await (await settled(strip)).boundingBox())!;
    const onStrip = () => page.mouse.move(box.x + box.width / 2, box.y + 240);
    const away = () => page.mouse.move(columnX + 600, 500);

    // Passing over the strip does nothing.
    await onStrip();
    await page.waitForTimeout(600);
    await away();
    await page.waitForTimeout(1400);
    await expect(strip).toBeVisible();
    expect(await widthOf(backlog)).toBe(64);

    // Resting on it opens it as a column over the board, which stays where it was.
    await onStrip();
    await expect(backlog).toHaveAttribute('data-peek', '');
    await expect(card(page, 'Peeked idea')).toBeVisible();
    await expect.poll(() => widthOf(backlog)).toBe(304);
    expect((await column.boundingBox())!.x).toBe(columnX);

    // Leaving it takes it back to its strip.
    await away();
    await expect(strip).toBeVisible();
    await expect(backlog).not.toHaveAttribute('data-peek');
    await expect.poll(() => widthOf(backlog)).toBe(64);

    // Used, it stays open, and the columns make room for it.
    await onStrip();
    await expect(backlog).toHaveAttribute('data-peek', '');
    await expect.poll(() => widthOf(backlog)).toBe(304);
    await backlog.getByRole('button', { name: 'All', exact: true }).click();
    await expect(backlog).not.toHaveAttribute('data-peek');
    await away();
    await page.waitForTimeout(800);
    await expect(backlog.getByRole('button', { name: 'Close backlog' })).toBeVisible();
    await expect.poll(async () => (await column.boundingBox())!.x).toBeGreaterThan(columnX + 200);

    // Opening a task from a peek keeps it open too.
    await closeBacklog(page);
    await onStrip();
    await expect(backlog).toHaveAttribute('data-peek', '');
    await expect.poll(() => widthOf(backlog)).toBe(304);
    await card(page, 'Peeked idea').click();
    await expect(backlog).not.toHaveAttribute('data-peek');
    await away();
    await page.waitForTimeout(800);
    await expect(backlog.getByRole('button', { name: 'Close backlog' })).toBeVisible();
  });

  test('a card dragged out of a peeked backlog lets it go back to its strip before the drop', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await fixture(page, true);
    await board.add('Peeked idea', 'Ideas');
    await board.add('Under review', 'Review');
    const backlog = rail(page, 'Backlog');
    await closeBacklog(page);
    const strip = page.getByRole('button', { name: /^Open backlog,/ });
    const box = (await (await settled(strip)).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 240);
    await expect(backlog).toHaveAttribute('data-peek', '');
    await settled(card(page, 'Peeked idea'));

    const review = page.getByRole('region', { name: 'Review', exact: true });
    await carry(page, card(page, 'Peeked idea'), [review], { drop: false });
    // Still held, the card has left the peek, which goes back to its strip.
    await expect(page.locator('[data-overlay]')).toHaveCount(1);
    await expect(backlog).not.toHaveAttribute('data-peek');
    await expect.poll(() => widthOf(backlog)).toBe(64);
    await page.mouse.up();

    await expect(review.getByRole('article', { name: /Peeked idea$/ })).toBeVisible();
    await expect
      .poll(async () => (await taskRow(page, board.headers, board.ids['Peeked idea']!))?.status_id)
      .toBe(board.status('Review'));
    await expect(strip).toBeVisible();
  });
});

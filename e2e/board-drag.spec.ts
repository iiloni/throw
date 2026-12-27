import { randomUUID } from 'node:crypto';
import {
  card,
  cardIds,
  carry,
  centre,
  finger,
  fixture,
  restingWidth,
  settled,
  taskRow,
} from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { cutOffServer } from './server-connection';

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'Phone moves have their own tests');

  test('a card dragged into another column lands between the cards it was dropped between', async ({
    page,
  }) => {
    const board = await fixture(page);
    await board.add('Second review', 'Review', 3, 'a1');
    await board.add('Third review', 'Review', 3, 'a5');
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await expect(review.getByRole('article')).toHaveCount(3);
    // In Compact the held card's own zone takes the column and High folds into a rail, so
    // read where the two Default cards are once the card is held.
    const held = card(page, 'Later position');
    await carry(page, held, [review], { drop: false });
    const firstBox = (await card(page, 'Second review').boundingBox())!;
    const secondBox = (await card(page, 'Third review').boundingBox())!;
    await page.mouse.move(
      firstBox.x + firstBox.width / 2,
      (firstBox.y + firstBox.height + secondBox.y) / 2,
      { steps: 10 },
    );
    await page.waitForTimeout(200);
    // Every frame of the landing: the card must never show in the column it left, as it
    // would if the board waited for sync to bring the row back. The watch starts with the
    // release itself: until then the held card stays mounted, unseen, in the column it left.
    await page.evaluate((id) => {
      (window as unknown as { landing: Promise<string[]> }).landing = new Promise((resolve) => {
        const lists = new Set<string>();
        const watch = () => {
          const started = performance.now();
          requestAnimationFrame(function sample(now) {
            const real = document.querySelector(`[data-card-id="${id}"]:not([data-overlay])`);
            const list = real?.closest('[data-drop-list]')?.getAttribute('data-drop-list');
            if (list) lists.add(list);
            if (now - started < 1200) requestAnimationFrame(sample);
            else resolve([...lists]);
          });
        };
        window.addEventListener('pointerup', watch, { capture: true, once: true });
      });
    }, board.ids['Later position']!);
    await page.mouse.up();
    expect(
      await page.evaluate(() => (window as unknown as { landing: Promise<string[]> }).landing),
    ).toEqual([`status:${board.status('Review')}`]);
    await expect
      .poll(() => cardIds(page, 'Review'))
      .toEqual([
        board.ids['Review this'],
        board.ids['Second review'],
        board.ids['Later position'],
        board.ids['Third review'],
      ]);
    await expect
      .poll(async () => {
        const row = await taskRow(page, board.headers, board.ids['Later position']!);
        return [row?.status_id, row?.priority];
      })
      .toEqual([board.status('Review'), '3']);
  });

  test('a selection dropped on another column fans out, each card flying to where it landed', async ({
    page,
  }) => {
    const board = await fixture(page);
    const titles = ['Earlier position', 'Later position', 'Low priority'];
    for (const title of titles) await card(page, title).click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('3 selected', { exact: true })).toBeVisible();
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await carry(page, card(page, 'Earlier position'), [review], { drop: false });
    await expect(review.getByText('Move 3 here')).toBeVisible();
    const ids = titles.map((title) => board.ids[title]!);
    // Every frame of the landing: whether a card ever shows beside its own copy. The watch
    // starts before the release, which a browser could otherwise run only once a landing this
    // short is over. Each copy is noted where it leaves the stack as it is added, before any frame
    // moves it: a long frame at the release would leave the first one the watch sees part way.
    type Landing = { doubled: string[]; starts: Record<string, { x: number; y: number }> };
    await page.evaluate(() => {
      const started = performance.now();
      const starts: Landing['starts'] = {};
      const doubled = new Set<string>();
      const added = new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            const copies = [node, ...node.querySelectorAll('[data-landing-copy]')].filter(
              (element): element is HTMLElement => element.matches('[data-landing-copy]'),
            );
            for (const copy of copies) {
              const id = copy.dataset.landingCopy!;
              const { x, y } = copy.getBoundingClientRect();
              starts[id] ??= { x, y };
            }
          }
      });
      added.observe(document.body, { childList: true, subtree: true });
      (window as unknown as { landing: Promise<Landing> }).landing = new Promise((resolve) => {
        requestAnimationFrame(function sample(now) {
          for (const copy of document.querySelectorAll<HTMLElement>('[data-landing-copy]')) {
            const id = copy.dataset.landingCopy!;
            const real = document.querySelector(`[data-card-id="${id}"]:not([data-overlay])`);
            if (real && getComputedStyle(real).visibility !== 'hidden') doubled.add(id);
          }
          if (now - started < 1400) requestAnimationFrame(sample);
          else {
            added.disconnect();
            resolve({ doubled: [...doubled], starts });
          }
        });
      });
    });
    await page.mouse.up();
    const landing = await page.evaluate(
      () => (window as unknown as { landing: Promise<Landing> }).landing,
    );
    // The lead flies as the held copy; each of the others gets a copy of its own.
    expect(Object.keys(landing.starts).sort()).toEqual(ids.slice(1).sort());
    expect(landing.doubled).toEqual([]);
    await expect(page.locator('[data-landing-copy]')).toHaveCount(0);
    for (const title of titles)
      await expect(review.getByRole('article', { name: new RegExp(`${title}$`) })).toBeVisible();
    // Each copy flew from the stack to its card, rather than showing where the card landed.
    for (const id of ids.slice(1)) {
      const from = landing.starts[id]!;
      const to = (await page.locator(`[data-card-id="${id}"]:not([data-overlay])`).boundingBox())!;
      expect(Math.hypot(to.x - from.x, to.y - from.y)).toBeGreaterThan(40);
    }
    // Each copy came to rest on its card.
    await expect
      .poll(async () => (await cardIds(page, 'Review')).filter((id) => ids.includes(id!)).length)
      .toBe(3);
    await expect
      .poll(async () => {
        const rows = await Promise.all(ids.map((id) => taskRow(page, board.headers, id)));
        return rows.map((row) => row?.status_id);
      })
      .toEqual(ids.map(() => board.status('Review')));
  });

  test('a card just picked up leaves its column as it was until it moves, and a drop then puts it back', async ({
    page,
  }) => {
    const board = await fixture(page);
    const build = page.getByRole('region', { name: 'Build', exact: true });
    const order = await cardIds(page, 'Build');
    const neighbours = ['Board parent', 'Later position', 'Low priority'].map((title) =>
      card(page, title),
    );
    const tops = () => Promise.all(neighbours.map(async (item) => (await item.boundingBox())!.y));
    // Cards settle into place as the board first appears; measure them at rest.
    for (const item of [...neighbours, card(page, 'Earlier position')]) await settled(item);
    const before = await tops();
    const start = await centre(card(page, 'Earlier position'));
    const lift = async () => {
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      // Past the slop, so it is held, but short of making way.
      await page.mouse.move(start.x + 4, start.y + 8, { steps: 4 });
      await expect(page.locator('[data-overlay]')).toBeVisible();
    };

    await lift();
    await page.waitForTimeout(400);
    // Nothing around it has moved: no rails, no labels, and its place is held open.
    await expect(build.locator('[data-drop-rail]')).toHaveCount(0);
    await expect(build.locator('[data-mode="open"], [data-mode="label"]')).toHaveCount(0);
    const held = await tops();
    for (const [index, top] of held.entries()) expect(top).toBeCloseTo(before[index]!, 0);
    await page.mouse.up();
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
    expect(await cardIds(page, 'Build')).toEqual(order);
    expect((await taskRow(page, board.headers, board.ids['Earlier position']!))?.position).toBe(
      'a0',
    );

    // Carried on, the column makes way: the other priorities fold into rails.
    await lift();
    await page.mouse.move(start.x, start.y + 40, { steps: 6 });
    await expect(build.locator('[data-drop-rail="1"]')).toBeVisible();
    await expect(build.locator('[data-drop-rail="5"]')).toBeVisible();
    // The column folded under a card that then stayed put: dropped, it keeps its place.
    await page.waitForTimeout(400);
    await page.mouse.up();
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
    expect(await cardIds(page, 'Build')).toEqual(order);
    expect((await taskRow(page, board.headers, board.ids['Earlier position']!))?.position).toBe(
      'a0',
    );
  });

  test('Escape puts a held card back and writes nothing', async ({ page }) => {
    const board = await fixture(page);
    const before = await cardIds(page, 'Build');
    await carry(page, card(page, 'Earlier position'), [card(page, 'Review this')], {
      drop: false,
    });
    await expect(page.locator('[data-overlay]')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
    expect(await cardIds(page, 'Build')).toEqual(before);
    const row = await taskRow(page, board.headers, board.ids['Earlier position']!);
    expect(row?.status_id).toBe(board.status('Build'));
  });

  test('held over a folded priority, a column opens that zone and the card takes its priority', async ({
    page,
  }) => {
    const board = await fixture(page);
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await carry(page, card(page, 'Later position'), [review], { drop: false });
    // Default is open for the held card; High lies folded above it.
    const high = review.locator('[data-drop-rail="2"]');
    await expect(high).toBeVisible();
    await page.mouse.move(...(Object.values(await centre(high)) as [number, number]), {
      steps: 6,
    });
    await expect(review.locator('[data-zone-header="2"]')).toHaveAttribute('data-mode', 'open');
    await page.mouse.up();
    await expect
      .poll(async () => {
        const row = await taskRow(page, board.headers, board.ids['Later position']!);
        return [row?.status_id, row?.priority];
      })
      .toEqual([board.status('Review'), '2']);
  });

  test('the backlog and closed rails turn into their statuses while a card is held', async ({
    page,
  }) => {
    const board = await fixture(page);
    const backlog = page.getByRole('complementary', { name: 'Backlog' });
    await carry(page, card(page, 'Earlier position'), [backlog], { drop: false });
    const planned = backlog.locator(`[data-drop-status="${board.status('Planned')}"]`);
    await expect(planned).toBeVisible();
    await page.mouse.move(...(Object.values(await centre(planned)) as [number, number]), {
      steps: 6,
    });
    await page.mouse.up();
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Build', exact: true }).getByRole('article', {
        name: /Earlier position$/,
      }),
    ).toHaveCount(0);

    const closed = page.getByRole('complementary', { name: 'Closed' });
    await carry(page, card(page, 'Low priority'), [closed], { drop: false });
    const done = closed.locator(`[data-drop-status="${board.status('Done')}"]`);
    await page.mouse.move(...(Object.values(await centre(done)) as [number, number]), {
      steps: 6,
    });
    await page.mouse.up();
    await expect
      .poll(async () => {
        const rows = await Promise.all(
          ['Earlier position', 'Low priority'].map((title) =>
            taskRow(page, board.headers, board.ids[title]!),
          ),
        );
        return rows.map((row) => [
          row?.status_id,
          row?.closed_at !== null && row?.closed_at !== undefined,
        ]);
      })
      .toEqual([
        [board.status('Planned'), false],
        [board.status('Done'), true],
      ]);
  });

  test('a card carried from the keyboard is announced at each step and written once', async ({
    page,
  }) => {
    const board = await fixture(page);
    const announcer = page.locator('[aria-live="assertive"]');
    const held = card(page, 'Earlier position');
    await held.focus();
    await expect(held).toHaveAccessibleDescription(/Space picks it up/);
    await page.keyboard.press('Space');
    await expect(announcer).toContainText(/Picked up/i);
    await page.keyboard.press('ArrowRight');
    await expect(announcer).toContainText('Review');
    // Nothing is written while the card is carried.
    expect((await taskRow(page, board.headers, board.ids['Earlier position']!))?.status_id).toBe(
      board.status('Build'),
    );
    await page.keyboard.press('Space');
    await expect(announcer).toContainText('Set down.');
    await expect(held).toBeFocused();
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Earlier position']!))?.status_id,
      )
      .toBe(board.status('Review'));

    // Escape puts a carried card back.
    await page.keyboard.press('Space');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('Escape');
    await expect(
      page.getByRole('region', { name: 'Review', exact: true }).getByRole('article', {
        name: /Earlier position$/,
      }),
    ).toBeVisible();
  });

  test('the backlog gallery makes room for a held card as it moves, as Catch’s does', async ({
    page,
  }) => {
    const board = await fixture(page);
    for (const [title, position] of [
      ['Gallery one', 'a1'],
      ['Gallery two', 'a2'],
      ['Gallery three', 'a3'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    // A wide window opens the backlog beside the board already.
    const opener = page.getByRole('button', { name: /^Open backlog,/ });
    if (await opener.count()) await opener.click();
    const backlog = page.getByRole('complementary', { name: 'Backlog' });
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    const gallery = backlog.getByRole('region', { name: 'Backlog tasks' });
    await expect(gallery.getByRole('article', { name: /Gallery three$/ })).toBeVisible();
    const first = (await (await settled(card(page, 'Gallery one'))).boundingBox())!;
    await carry(
      page,
      card(page, 'Gallery three'),
      [{ x: first.x + first.width * 0.4, y: first.y + first.height / 2 }],
      { drop: false },
    );
    // A gap opens where it would land, and the cards it displaces spring along to make room.
    await expect(gallery.locator('[data-gap]')).toHaveCount(1);
    await expect
      .poll(async () => (await card(page, 'Gallery one').boundingBox())!.x)
      .toBeGreaterThan(first.x + first.width / 2);
    await page.mouse.up();
    const order = () =>
      gallery
        .getByRole('article')
        .evaluateAll((cards) =>
          cards.map((item) => item.getAttribute('aria-label')?.replace(/^\S+ /, '')),
        );
    await expect
      .poll(async () => (await order()).filter((title) => title?.startsWith('Gallery')))
      .toEqual(['Gallery three', 'Gallery one', 'Gallery two']);
    await expect
      .poll(async () => {
        const [three, one] = await Promise.all(
          ['Gallery three', 'Gallery one'].map((title) =>
            taskRow(page, board.headers, board.ids[title]!),
          ),
        );
        return String(three?.position) < String(one?.position);
      })
      .toBe(true);
  });
  test('a gallery keeps its width under a held card, with the active statuses beside it', async ({
    page,
  }) => {
    const board = await fixture(page);
    for (const [title, position] of [
      ['Steady one', 'a1'],
      ['Steady two', 'a2'],
      ['Steady three', 'a3'],
    ] as const)
      await board.add(title, 'Ideas', 3, position);
    const opener = page.getByRole('button', { name: /^Open backlog,/ });
    if (await opener.count()) await opener.click();
    const backlog = page.getByRole('complementary', { name: 'Backlog' });
    await backlog.getByRole('button', { name: 'Open as a gallery' }).click();
    const gallery = backlog.getByRole('region', { name: 'Backlog tasks' });
    const steady = card(page, 'Steady one');
    const before = (await (await settled(steady)).boundingBox())!;
    const width = await restingWidth(gallery);
    const closed = page.getByRole('complementary', { name: 'Closed' });
    const review = closed.locator(`[data-drop-status="${board.status('Review')}"]`);
    // Carried to the strip beside the gallery, where the covered columns' statuses wait.
    await carry(page, card(page, 'Steady three'), [closed], { drop: false });
    await expect(review).toBeVisible();
    await expect(closed.locator(`[data-drop-status="${board.status('Done')}"]`)).toBeVisible();
    // Nothing gave the dropzones room: the gallery and its cards keep their widths, and the
    // cards their columns, so a card set down among them lands where it was aimed.
    await settled(steady);
    expect((await gallery.boundingBox())!.width).toBe(width);
    const during = (await steady.boundingBox())!;
    expect(during.x).toBe(before.x);
    expect(during.width).toBe(before.width);
    const target = await centre(review);
    await page.mouse.move(target.x, target.y, { steps: 6 });
    await expect(review).toHaveClass(/border-brand/);
    await page.mouse.up();
    await expect
      .poll(async () => (await taskRow(page, board.headers, board.ids['Steady three']!))?.status_id)
      .toBe(board.status('Review'));
    expect((await gallery.boundingBox())!.width).toBe(width);
  });
});

test.describe('sync', () => {
  test.skip(({ isMobile }) => isMobile, 'Moves sync the same from either layout');

  test('a move made offline shows at once and reaches the server on reconnect', async ({
    page,
  }) => {
    const board = await fixture(page);
    const server = await cutOffServer(page);
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await carry(page, card(page, 'Later position'), [review]);
    await expect(review.getByRole('article', { name: /Later position$/ })).toBeVisible();
    expect((await taskRow(page, board.headers, board.ids['Later position']!))?.status_id).toBe(
      board.status('Build'),
    );
    await server.up();
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Later position']!))?.status_id,
        {
          timeout: 30_000,
        },
      )
      .toBe(board.status('Review'));
    await expect(review.getByRole('article', { name: /Later position$/ })).toBeVisible();
  });

  test('a card another device moves while it is held stays in hand, then is not written over', async ({
    page,
  }) => {
    const board = await fixture(page);
    const id = board.ids['Earlier position']!;
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await carry(page, card(page, 'Earlier position'), [review], { drop: false });
    const moved = await page.request.patch(`/api/tasks/${id}`, {
      headers: board.headers,
      data: {
        changeId: randomUUID(),
        changes: { statusId: { before: board.status('Build'), after: board.status('Done') } },
      },
    });
    expect(moved.status()).toBe(200);
    // The other device's change has arrived by now; the held card neither jumps nor vanishes.
    await page.waitForTimeout(1500);
    await expect(page.locator('[data-overlay]')).toBeVisible();
    await page.mouse.up();
    await expect(page.locator('[aria-live="assertive"]')).toContainText(
      'changed on another device',
    );
    await expect(review.getByRole('article', { name: /Earlier position$/ })).toHaveCount(0);
    await page.waitForTimeout(1000);
    expect((await taskRow(page, board.headers, id))?.status_id).toBe(board.status('Done'));
  });

  test('another device adding to a column while a card is held lands the card where it was dropped', async ({
    page,
  }) => {
    const board = await fixture(page);
    await board.add('Second review', 'Review', 3, 'a5');
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await expect(review.getByRole('article')).toHaveCount(2);
    const held = card(page, 'Later position');
    await carry(page, held, [review], { drop: false });
    const below = (await card(page, 'Second review').boundingBox())!;
    await page.mouse.move(below.x + below.width / 2, below.y + 4, { steps: 8 });
    await page.waitForTimeout(200);
    const before = await cardIds(page, 'Review');
    await board.add('Arrived meanwhile', 'Review', 3, 'a0');
    await page.waitForTimeout(1500);
    // Sync waits for the drop: the column the card is held over does not change under it.
    expect(await cardIds(page, 'Review')).toEqual(before);
    await page.mouse.up();
    await expect
      .poll(() => cardIds(page, 'Review'))
      .toEqual([
        board.ids['Review this'],
        board.ids['Arrived meanwhile'],
        board.ids['Later position'],
        board.ids['Second review'],
      ]);
  });
});

/** Where a target comes to rest, once the drawer or pager carrying it has stopped moving. */
test.describe('phone', () => {
  test.skip(({ isMobile, browserName }) => !isMobile || browserName !== 'chromium', 'Touch input');

  const tile = (page: Page, statusId: string) => page.locator(`[data-drop-status="${statusId}"]`);
  const statusOf = async (page: Page, headers: Record<string, string>, id: string) =>
    (await taskRow(page, headers, id))?.status_id;

  test('a long press selects, taps add to it, and the move drawer sends the selection together', async ({
    page,
  }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    await touch.press(card(page, 'Earlier position'));
    await touch.lift();
    await expect(page.getByText('1 selected')).toBeVisible();
    await touch.tap(card(page, 'Later position'));
    await expect(page.getByText('2 selected')).toBeVisible();
    await touch.tap(
      page
        .getByRole('toolbar', { name: 'Selected tasks' })
        .getByRole('button', { name: 'Change status' }),
    );
    await touch.tap(tile(page, board.status('Review')));
    await expect
      .poll(async () =>
        Promise.all(
          ['Earlier position', 'Later position'].map(async (title) => {
            const row = await taskRow(page, board.headers, board.ids[title]!);
            return [row?.status_id, row?.priority];
          }),
        ),
      )
      .toEqual([
        [board.status('Review'), '3'],
        [board.status('Review'), '3'],
      ]);
    await expect(page.getByText('2 selected')).toHaveCount(0);
  });

  test('a held card waits at the edge for the next column and lands in it', async ({ page }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    const width = page.viewportSize()!.width;
    const start = await centre(await settled(card(page, 'Low priority')));
    await touch.press(start);
    await touch.move({ x: start.x + 20, y: start.y + 20 }, 150);
    await touch.move({ x: width - 12, y: start.y + 40 });
    await expect(
      page.getByRole('navigation', { name: 'Columns' }).getByRole('button', { name: 'Review' }),
    ).toHaveAttribute('aria-current', 'page');
    await touch.move({ x: width / 2, y: 320 });
    await touch.hold(300);
    await touch.lift();
    await expect
      .poll(() => statusOf(page, board.headers, board.ids['Low priority']!))
      .toBe(board.status('Review'));
  });

  test('the done pocket past the last column finishes a card and bumps the count', async ({
    page,
  }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    const width = page.viewportSize()!.width;
    await page
      .getByRole('navigation', { name: 'Columns' })
      .getByRole('button', { name: 'Review' })
      .click();
    const count = page.getByRole('button', { name: / closed\. Show closed tasks$/ });
    const before = Number((await count.getAttribute('aria-label'))?.match(/^\d+/)?.[0]);
    const start = await centre(await settled(card(page, 'Review this')));
    await touch.press(start);
    await touch.move({ x: start.x + 20, y: start.y + 20 }, 150);
    await touch.move({ x: width - 14, y: start.y + 60 });
    await expect(tile(page, board.status('Done'))).toBeVisible();
    await touch.hold(300);
    await touch.lift();
    await expect(count).toHaveAttribute('aria-label', new RegExp(`^${before + 1} closed\\.`));
    await expect
      .poll(() => statusOf(page, board.headers, board.ids['Review this']!))
      .toBe(board.status('Done'));
  });

  test('a card dragged onto the dock opens the move drawer and goes to the status it is dropped on', async ({
    page,
  }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    const { width, height } = page.viewportSize()!;
    const start = await centre(await settled(card(page, 'Later position')));
    await touch.press(start);
    await touch.move({ x: start.x, y: start.y + 30 }, 150);
    await touch.move({ x: width / 2, y: height - 40 });
    const ideas = tile(page, board.status('Ideas')).last();
    await expect(ideas).toBeVisible();
    // The hint fades out under the grid and goes, rather than staying behind it.
    await expect(page.locator('[data-move-panel="hint"]')).toHaveCount(0);
    await touch.move(ideas);
    await touch.hold(300);
    await touch.lift();
    // The target fades into the dock and goes with all its views.
    await expect(page.locator('[data-move-panel]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'New task' })).toBeVisible();
    await expect
      .poll(() => statusOf(page, board.headers, board.ids['Later position']!))
      .toBe(board.status('Ideas'));
  });

  test('the half-open backlog supplies a card to the board', async ({ page }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    const width = page.viewportSize()!.width;
    await page.getByRole('button', { name: /^Backlog \d+$/ }).click();
    await expect(card(page, 'Planned first')).toBeVisible();
    const start = await centre(await settled(card(page, 'Planned first')));
    await touch.press(start);
    await touch.move({ x: start.x, y: start.y - 30 }, 150);
    await touch.move({ x: width / 2, y: 260 });
    await touch.hold(400);
    await touch.lift();
    await expect
      .poll(() => statusOf(page, board.headers, board.ids['Planned first']!))
      .toBe(board.status('Build'));
  });
});

test.describe('phone swipes', () => {
  test.skip(({ isMobile, browserName }) => !isMobile || browserName !== 'chromium', 'Touch input');

  test('horizontal swipes starting on a card turn between columns without closing it', async ({
    page,
  }) => {
    const board = await fixture(page);
    const touch = await finger(page);
    const columns = page.getByRole('navigation', { name: 'Columns' });
    // Leftwards over a card turns to the next column.
    // From the card's right edge across most of the page, so the pager's snap cannot
    // settle back under a slow runner's late fling.
    const buildBox = (await (await settled(card(page, 'Low priority'))).boundingBox())!;
    const low = { x: buildBox.x + buildBox.width - 24, y: buildBox.y + buildBox.height / 2 };
    await touch.press(low, 30);
    await touch.move({ x: buildBox.x + 24, y: low.y }, 250);
    await touch.lift();
    await expect(columns.getByRole('button', { name: 'Review' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    // Rightwards over a card turns back to the previous column instead of closing it into Done.
    const reviewBox = (await (await settled(card(page, 'Review this'))).boundingBox())!;
    const review = { x: reviewBox.x + 24, y: reviewBox.y + reviewBox.height / 2 };
    await touch.press(review, 30);
    await touch.move({ x: reviewBox.x + reviewBox.width - 24, y: review.y }, 250);
    await touch.lift();
    await expect(columns.getByRole('button', { name: 'Build' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await page.waitForTimeout(400);
    expect((await taskRow(page, board.headers, board.ids['Review this']!))?.status_id).toBe(
      board.status('Review'),
    );
  });
});

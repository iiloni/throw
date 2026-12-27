import { randomUUID } from 'node:crypto';
import { card, carry, fixture, settled, taskRow } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

const region = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
// A phone's folded handle also says how many tasks the column holds.
const expand = (page: Page, name: string) =>
  page.getByRole('button', { name: new RegExp(`^Expand ${name} column(, \\d+ tasks?)?$`) });
const collapse = (page: Page, name: string) =>
  page.getByRole('button', { name: `Collapse ${name} column`, exact: true });
const segment = (name: string) => new RegExp(`^${name}, \\d+ tasks?$`);
const AUTO = 'Auto-collapse when empty';

/**
 * Keeps the app from saving task rows on this device, as a slow disk does, until released: another
 * page holds the lock each save takes (`saveInOrder` in `lib/localStore.ts`).
 */
async function holdTaskSaves(page: Page) {
  const holder = await page.context().newPage();
  await holder.route('**/holder', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  const userId = await page.evaluate(async () => {
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    return getSignedInUser().id as string;
  });
  await holder.goto(new URL('/holder', page.url()).href);
  await holder.evaluate(
    (name) =>
      new Promise<void>((held) => {
        void navigator.locks.request(name, () => {
          held();
          return new Promise(() => {});
        });
      }),
    `throw-${userId}:tasks:save`,
  );
  // Closing the page lets go of the lock.
  return () => holder.close();
}

/**
 * Waits until another device's move shows on this one. Postgres can keep Electric waiting for up to
 * 20 seconds on a quiet server (`docs/rules/sync.md`), and what the board does then has its own time.
 */
const waitForMove = (page: Page, id: string, statusId: string) =>
  expect
    .poll(
      () =>
        page.evaluate(async (id) => {
          const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
          return tasksCollection.get(id)?.statusId as string | undefined;
        }, id),
      { timeout: 25_000 },
    )
    .toBe(statusId);

/** The fixture's board with an empty active column, Testing, between Build and Review. */
async function withTesting(page: Page) {
  const board = await fixture(page);
  const testing = randomUUID();
  const response = await page.request.post('/api/statuses', {
    headers: board.headers,
    data: {
      id: testing,
      projectId: board.projectId,
      category: 'active',
      name: 'Testing',
      position: 'a0V',
      isDefault: false,
    },
  });
  expect(response.status()).toBe(201);
  /** Moves a task as another device would. */
  async function move(id: string, before: string, after: string) {
    const moved = await page.request.patch(`/api/tasks/${id}`, {
      headers: board.headers,
      data: { changeId: randomUUID(), changes: { statusId: { before, after } } },
    });
    expect(moved.ok()).toBe(true);
  }
  return { ...board, testing, move };
}

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'Desktop columns');
  test.beforeEach(async ({ page }) => page.setViewportSize({ width: 1440, height: 900 }));

  test('a column set to auto-collapse folds while empty, takes a drop as a strip and opens with it', async ({
    page,
  }) => {
    // Another device's moves can take most of a minute between them (`waitForMove`).
    test.slow();
    const board = await withTesting(page);
    await collapse(page, 'Testing').click({ button: 'right' });
    await page.getByRole('menuitemcheckbox', { name: AUTO }).click();
    const strip = expand(page, 'Testing');
    await expect(strip).toHaveAttribute('aria-expanded', 'false');

    // Under a held card it stays a strip, and the drop lands on it.
    const before = await (await settled(strip)).boundingBox();
    await carry(page, card(page, 'Earlier position'), [strip], { drop: false });
    await expect(strip).toHaveAttribute('data-over', '');
    expect(await strip.boundingBox()).toEqual(before);
    await page.mouse.up();
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Earlier position']!))?.status_id,
      )
      .toBe(board.testing);
    await expect(collapse(page, 'Testing')).toBeVisible();
    await expect(region(page, 'Testing').getByRole('article')).toHaveCount(1);

    // Emptied from another device, it folds again.
    await board.move(board.ids['Earlier position']!, board.testing, board.status('Build'));
    await waitForMove(page, board.ids['Earlier position']!, board.status('Build'));
    await expect(expand(page, 'Testing')).toBeVisible();

    // Opened by hand while empty, it stays open, and the setting is kept on the device.
    await expand(page, 'Testing').click();
    await expect(collapse(page, 'Testing')).toBeVisible();
    await page.reload();
    await expect(collapse(page, 'Testing')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
    await collapse(page, 'Testing').click({ button: 'right' });
    await expect(page.getByRole('menuitemcheckbox', { name: AUTO })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.keyboard.press('Escape');
    // The next card in and out ends the fold made by hand.
    await board.move(board.ids['Review this']!, board.status('Review'), board.testing);
    await waitForMove(page, board.ids['Review this']!, board.testing);
    await expect(region(page, 'Testing').getByRole('article')).toHaveCount(1);
    await board.move(board.ids['Review this']!, board.testing, board.status('Review'));
    await waitForMove(page, board.ids['Review this']!, board.status('Review'));
    await expect(expand(page, 'Testing')).toBeVisible();
  });

  test('a column opened by hand stays open when the device reloads with older rows', async ({
    page,
  }) => {
    const board = await withTesting(page);
    const id = board.ids['Earlier position']!;
    const cards = region(page, 'Testing').getByRole('article');
    await collapse(page, 'Testing').click({ button: 'right' });
    await page.getByRole('menuitemcheckbox', { name: AUTO }).click();
    await expect(expand(page, 'Testing')).toBeVisible();
    await board.move(id, board.status('Build'), board.testing);
    await expect(cards).toHaveCount(1);
    const stored = () =>
      page.evaluate(async (id) => {
        const { tasksCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
        const rows: { key: string; value: { statusId: string } }[] =
          await tasksCollection.config.persistence.adapter.scanRows('tasks');
        return rows.find((row) => row.key === id)?.value.statusId;
      }, id);
    await expect.poll(stored).toBe(board.testing);

    // The card leaves from another device, on screen but not yet saved on this one.
    const release = await holdTaskSaves(page);
    await board.move(id, board.testing, board.status('Build'));
    await expect(expand(page, 'Testing')).toBeVisible();
    await expand(page, 'Testing').click();
    await expect(collapse(page, 'Testing')).toBeVisible();

    // The next start shows the older rows, with the card still in the column, until sync answers.
    let answer = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    await page.route('**/api/shapes/tasks?**', async (route) => {
      await answered;
      await route.continue();
    });
    await page.reload({ waitUntil: 'commit' });
    await release();
    await expect(cards).toHaveCount(1, { timeout: APP_LOAD_TIMEOUT });
    answer();
    await expect(region(page, 'Build').locator(`[data-card-id="${id}"]`)).toBeVisible();
    await expect(collapse(page, 'Testing')).toBeVisible();
    await expect(cards).toHaveCount(0);
  });

  test('a card carried from the keyboard opens an auto-collapsed column, which folds again if it moves on', async ({
    page,
  }) => {
    const board = await withTesting(page);
    await collapse(page, 'Testing').click({ button: 'right' });
    await page.getByRole('menuitemcheckbox', { name: AUTO }).click();
    await expect(expand(page, 'Testing')).toBeVisible();
    // The closing menu moves the focus once more, which would take it from the card.
    await expect(page.getByRole('menu')).toHaveCount(0);
    const carried = () => page.getByRole('article', { name: /Earlier position$/ });
    await card(page, 'Earlier position').focus();
    await page.keyboard.press('Space');
    // The column opens so the carried card keeps its focus on screen.
    await page.keyboard.press('ArrowRight');
    await expect(region(page, 'Testing').getByRole('article')).toHaveCount(1);
    await expect(carried()).toBeFocused();
    // Carried on, the column it left folds again.
    await page.keyboard.press('ArrowRight');
    await expect(expand(page, 'Testing')).toBeVisible();
    await expect(carried()).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(collapse(page, 'Testing')).toBeVisible();
    await page.keyboard.press('Space');
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Earlier position']!))?.status_id,
      )
      .toBe(board.testing);
    // Set down in it, the column holds a card and stays open.
    await expect(collapse(page, 'Testing')).toBeVisible();
    await expect(region(page, 'Testing').getByRole('article')).toHaveCount(1);
  });
});

test.describe('phone', () => {
  test.skip(({ isMobile }) => !isMobile, 'Phone layout');

  const current = (page: Page) =>
    page.getByRole('navigation', { name: 'Columns' }).locator('[aria-current="page"]');

  test('the fold control sets a column to auto-collapse, and it is skipped while empty', async ({
    page,
  }) => {
    const board = await withTesting(page);
    const columns = page.getByRole('navigation', { name: 'Columns' });
    await columns.getByRole('button', { name: segment('Testing') }).click();
    await expect(current(page)).toHaveAccessibleName(segment('Testing'));
    const folding = page.getByRole('button', { name: 'Folding for Testing', exact: true });
    await folding.click();
    const choices = page.getByRole('radiogroup', { name: 'Folding for Testing' });
    await expect(choices.getByRole('radio', { name: 'Open' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await choices.getByRole('radio', { name: 'Auto' }).click();
    await expect(choices).toHaveCount(0);
    // Folded at once: the next column takes its place.
    await expect(expand(page, 'Testing')).toBeVisible();
    await expect(current(page)).toHaveAccessibleName(segment('Review'));
    await expect(page.locator('[data-pager] > [data-page]')).toHaveCount(2);

    // Opened by hand while empty, Auto chosen again folds it and keeps it on auto.
    await expand(page, 'Testing').click();
    await expect(current(page)).toHaveAccessibleName(segment('Testing'));
    await folding.click();
    await choices.getByRole('radio', { name: 'Auto' }).click();
    await expect(expand(page, 'Testing')).toBeVisible();
    await expect(page.locator('[data-pager] > [data-page]')).toHaveCount(2);

    // A card arriving opens it; leaving, it folds again.
    await board.move(board.ids['Review this']!, board.status('Review'), board.testing);
    await expect(columns.getByRole('button', { name: 'Testing, 1 task' })).toBeVisible();
    await expect(page.locator('[data-pager] > [data-page]')).toHaveCount(3);
    // Open, its fold control says it is on auto.
    await columns.getByRole('button', { name: 'Testing, 1 task' }).click();
    await folding.click();
    await expect(choices.getByRole('radio', { name: 'Auto' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    await page.keyboard.press('Escape');
    await expect(choices).toHaveCount(0);
    await expect(folding).toBeFocused();
    await board.move(board.ids['Review this']!, board.testing, board.status('Review'));
    await expect(expand(page, 'Testing')).toBeVisible();
    await expect(page.locator('[data-pager] > [data-page]')).toHaveCount(2);

    // Fold turns auto off: folded with a card in it, it stays folded until opened by hand.
    await board.move(board.ids['Review this']!, board.status('Review'), board.testing);
    await columns.getByRole('button', { name: 'Testing, 1 task' }).click();
    await folding.click();
    await choices.getByRole('radio', { name: 'Fold' }).click();
    await expect(expand(page, 'Testing')).toBeVisible();
    await board.move(board.ids['Review this']!, board.testing, board.status('Review'));
    await board.move(board.ids['Review this']!, board.status('Review'), board.testing);
    await expect(
      columns.getByRole('button', { name: 'Expand Testing column, 1 task' }),
    ).toBeVisible();
    await expand(page, 'Testing').click();
    await folding.click();
    await expect(choices.getByRole('radio', { name: 'Open' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });
});

import { randomUUID } from 'node:crypto';
import { card, carry, finger, settled, taskRow, workspaceFixture } from './board-helpers';
import { expect, type Locator, type Page, test } from './fixtures';

const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });
const names = (cards: Locator) =>
  cards.evaluateAll((items) =>
    items.map((item) => item.getAttribute('aria-label')?.replace(/^\S+ /, '')).sort(),
  );
// Within a band, projects' cards interleave in no promised order, so these compare sets.
const titles = (page: Page, name: string) => names(column(page, name).getByRole('article'));
const band = (page: Page, name: string, priority: string) =>
  names(column(page, name).getByRole('region', { name: priority }).getByRole('article'));

const middle = async (target: Locator): Promise<[number, number]> => {
  const box = (await target.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
};
const lanes = (page: Page) =>
  page
    .locator('[data-column]')
    .evaluateAll((items) => items.map((item) => item.getAttribute('data-column')));

type Fixture = Awaited<ReturnType<typeof workspaceFixture>>;

/** A third project whose statuses are Garden's, each spelled its own way. */
async function addOrchard(page: Page, board: Fixture) {
  const projectId = randomUUID();
  const statusIds: Record<string, string> = {};
  const statuses = (
    [
      ['ideas', 'backlog', true],
      ['DOING', 'active', true],
      ['Done', 'done', true],
      ['Cancelled', 'cancelled', true],
    ] as const
  ).map(([name, category, isDefault]) => {
    const id = randomUUID();
    statusIds[name.toLowerCase()] = id;
    return { id, name, category, position: 'a0', isDefault };
  });
  const created = await page.request.post('/api/projects', {
    headers: board.headers,
    data: {
      id: projectId,
      workspaceId: board.workspaceId,
      name: 'Orchard',
      key: 'ORC',
      color: 'green',
      icon: null,
      position: 'a2',
      statuses,
    },
  });
  expect(created.status()).toBe(201);
  const ids: Record<string, string> = {};
  for (const [title, status, priority] of [
    ['Graft the pear', 'ideas', 3],
    ['Net the cherries', 'doing', 2],
    ['Picked plums', 'done', 3],
  ] as const) {
    const id = randomUUID();
    const response = await page.request.post('/api/tasks', {
      headers: board.headers,
      data: {
        id,
        projectId,
        title,
        statusId: statusIds[status],
        priority,
        position: 'a0',
        parentId: null,
        description: null,
        descriptionVersion: null,
      },
    });
    expect(response.status()).toBe(201);
    ids[title] = id;
  }
  return { projectId, statusIds, ids };
}

/** Chooses the board's projects as its filter would, and loads the board again. */
async function choose(page: Page, board: Fixture, projectIds: string[]) {
  await page.evaluate(([key, ids]) => localStorage.setItem(key, JSON.stringify(ids)), [
    `throw-board-projects:workspace:${board.workspaceId}`,
    projectIds,
  ] as const);
  await page.reload();
}

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'The phone has its own test');

  test('matching statuses mirror into lanes, and a category that differs is one column', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await workspaceFixture(page);
    // Both projects have Ideas, Done and Cancelled; only Kitchen has Tasting among its active.
    await expect
      .poll(() => lanes(page))
      .toEqual([
        'lane:backlog:ideas',
        'category:active',
        'lane:done:done',
        'lane:cancelled:cancelled',
      ]);
    // Bands by priority, across projects.
    await expect(card(page, 'Prune roses')).toBeVisible();
    await expect
      .poll(() => band(page, 'Active', 'Critical'))
      .toEqual(['Bake bread', 'Water tomatoes']);
    await expect
      .poll(() => band(page, 'Active', 'Default'))
      .toEqual(['Simmer stock', 'Taste the soup']);
    await expect.poll(() => band(page, 'Active', 'Low')).toEqual(['Prune roses']);
    const regions = await column(page, 'Active')
      .getByRole('region')
      .evaluateAll((items) => items.map((item) => item.getAttribute('aria-label')));
    expect(regions).toEqual(['Critical', 'Default', 'Low']);
    // Cards in the whole category name their own status; a lane's need not.
    await expect(card(page, 'Taste the soup')).toContainText('Tasting');
    await expect(card(page, 'Simmer stock')).toContainText('Doing');
    await expect(card(page, 'Sharpen knives')).not.toContainText('Ideas');
    await expect.poll(() => titles(page, 'Ideas')).toEqual(['Plan the beds', 'Sharpen knives']);
    await expect(card(page, 'Water tomatoes')).toHaveAttribute('data-color', 'orange');
    await expect(card(page, 'Bake bread')).toHaveAttribute('data-color', 'teal');
    await expect(card(page, 'Water tomatoes')).toContainText('GDN-');
    await expect.poll(() => titles(page, 'Done')).toEqual(['Pick apples', 'Wash up']);
    // Cancelled starts folded, and opening it is remembered.
    await expect(column(page, 'Cancelled').getByRole('article')).toHaveCount(0);
    await page.getByRole('button', { name: 'Expand Cancelled column' }).click();
    await expect(card(page, 'Flambé')).toBeVisible();
    await page.reload();
    await expect(card(page, 'Flambé')).toBeVisible({ timeout: 30_000 });
  });

  test('a held card picks its own status in a whole category, and takes its own in a lane', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await workspaceFixture(page);
    // Back over Active, Kitchen's card offers Kitchen's active statuses.
    await carry(page, card(page, 'Simmer stock'), [column(page, 'Done'), column(page, 'Active')], {
      drop: false,
    });
    await expect(column(page, 'Active')).toContainText('Kitchen · Active');
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Kitchen/Doing']}"]`),
    ).toBeVisible();
    const tasting = page.locator(`[data-drop-status="${board.statusIds['Kitchen/Tasting']}"]`);
    const box = (await tasting.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect
      .poll(async () => (await taskRow(page, board.headers, board.ids['Simmer stock']!))?.status_id)
      .toBe(board.statusIds['Kitchen/Tasting']);
    await expect(card(page, 'Simmer stock')).toContainText('Tasting');

    // A Garden card offers Garden's own, without Kitchen's Tasting.
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
    await carry(
      page,
      card(page, 'Water tomatoes'),
      [column(page, 'Done'), column(page, 'Active')],
      {
        drop: false,
      },
    );
    await expect(column(page, 'Active')).toContainText('Garden · Active');
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Garden/Doing']}"]`),
    ).toBeVisible();
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Kitchen/Tasting']}"]`),
    ).toHaveCount(0);
    // On to Done, a lane: dropped there, it lands in Garden's own Done.
    await page.mouse.move(...(await middle(column(page, 'Done'))), { steps: 8 });
    const label = column(page, 'Done').getByText('Garden · Done');
    await expect(label).toBeVisible();
    const at = (await label.boundingBox())!;
    await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2, { steps: 6 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Water tomatoes']!))?.status_id,
      )
      .toBe(board.statusIds['Garden/Done']);
    await expect(
      column(page, 'Done').getByRole('article', { name: /Water tomatoes$/ }),
    ).toBeVisible();
  });

  test('a card just picked up keeps its column until it moves', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await workspaceFixture(page);
    const doing = column(page, 'Active');
    const start = (await card(page, 'Simmer stock').boundingBox())!;
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 4, y + 8, { steps: 4 });
    await expect(page.locator('[data-overlay]')).toBeVisible();
    await page.waitForTimeout(300);
    // Its own column does not turn into its status under a card that has not moved.
    await expect(doing).not.toContainText('Kitchen · Active');
    await page.mouse.move(x, y + 40, { steps: 6 });
    await expect(doing).toContainText('Kitchen · Active');
    await page.keyboard.press('Escape');
    await page.mouse.up();
    await expect(page.locator('[data-overlay]')).toHaveCount(0);
  });

  test('a selection across projects moves to a lane, each to its own project’s status', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await workspaceFixture(page);
    await card(page, 'Bake bread').click({ modifiers: ['ControlOrMeta'] });
    await card(page, 'Prune roses').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('2 selected')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Selected tasks' })
      .getByRole('button', { name: 'Change status' })
      .click();
    const targets = page.getByRole('region', { name: 'Status', exact: true });
    // The two projects' columns: their lanes, and Active for the statuses that differ.
    await expect(targets.locator('[data-drop-status="category:active"]')).toBeVisible();
    await expect(targets.locator('[data-drop-status="lane:active:tasting"]')).toHaveCount(0);
    await targets.locator('[data-drop-status="lane:done:done"]').click();
    await expect
      .poll(async () => [
        (await taskRow(page, board.headers, board.ids['Bake bread']!))?.status_id,
        (await taskRow(page, board.headers, board.ids['Prune roses']!))?.status_id,
      ])
      .toEqual([board.statusIds['Kitchen/Done'], board.statusIds['Garden/Done']]);
  });

  test('choosing projects shows only theirs, and the device keeps the choice', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await workspaceFixture(page);
    await page.keyboard.press('ControlOrMeta+k');
    await page
      .getByRole('search', { name: 'Search the board', exact: true })
      .getByRole('button', { name: 'Filter and sort', exact: true })
      .click();
    await page
      .getByRole('tablist', { name: 'Filter type' })
      .getByRole('tab', { name: 'Projects', exact: true })
      .click();
    const filters = page.getByRole('region', { name: 'Filters and sort' });
    await filters.getByRole('button', { name: 'Garden, 4 tasks', exact: true }).click();
    // Garden's statuses alone all mirror.
    await expect.poll(() => lanes(page)).toContain('lane:active:doing');
    await expect(card(page, 'Bake bread')).toHaveCount(0);
    // Closing the search leaves the board on Garden.
    await page
      .getByRole('search', { name: 'Search the board', exact: true })
      .getByRole('button', { name: 'Close search', exact: true })
      .click();
    await expect(page.getByRole('search', { name: 'Search the board' })).toHaveCount(0);
    await expect(card(page, 'Water tomatoes')).toBeVisible();
    await expect(card(page, 'Bake bread')).toHaveCount(0);
    // As do leaving the board and reloading it.
    await page.goto(`/w/${board.workspaceId}/p/${board.projectIds.Kitchen}`);
    await expect(card(page, 'Bake bread')).toBeVisible({ timeout: 30_000 });
    await page.goto(`/w/${board.workspaceId}/board`);
    await expect(card(page, 'Water tomatoes')).toBeVisible({ timeout: 30_000 });
    await expect(card(page, 'Bake bread')).toHaveCount(0);
    // One project is a project board: its backlog and closed work in rails.
    await expect.poll(() => lanes(page)).toEqual(['lane:active:doing']);
    await expect(page.getByRole('complementary', { name: 'Backlog' })).toBeVisible();
  });

  test('projects that share their statuses show as one project board', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const board = await workspaceFixture(page);
    const orchard = await addOrchard(page, board);
    await choose(page, board, [board.projectIds.Garden!, orchard.projectId]);
    await expect(column(page, 'Doing')).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => lanes(page)).toEqual(['lane:active:doing']);
    await expect
      .poll(() => titles(page, 'Doing'))
      .toEqual(['Net the cherries', 'Prune roses', 'Water tomatoes']);
    await expect(card(page, 'Net the cherries')).toHaveAttribute('data-color', 'green');
    await expect(card(page, 'Net the cherries')).toContainText('ORC-');
    await expect(page.getByRole('complementary', { name: 'Backlog' })).toBeVisible();
    await expect(card(page, 'Bake bread')).toHaveCount(0);

    // A selection across both goes to each one's own Done.
    await card(page, 'Water tomatoes').click({ modifiers: ['ControlOrMeta'] });
    await card(page, 'Net the cherries').click({ modifiers: ['ControlOrMeta'] });
    await expect(page.getByText('2 selected')).toBeVisible();
    await page
      .getByRole('toolbar', { name: 'Selected tasks' })
      .getByRole('button', { name: 'Change status' })
      .click();
    await page
      .getByRole('region', { name: 'Status', exact: true })
      .locator('[data-drop-status="lane:done:done"]')
      .click();
    await expect
      .poll(async () => [
        (await taskRow(page, board.headers, board.ids['Water tomatoes']!))?.status_id,
        (await taskRow(page, board.headers, orchard.ids['Net the cherries']!))?.status_id,
      ])
      .toEqual([board.statusIds['Garden/Done'], orchard.statusIds.done]);
    await expect(column(page, 'Doing').getByRole('article')).toHaveCount(1);

    // With Kitchen, whose active statuses differ, the board mirrors what they share again,
    // cross-fading from one layout to the other.
    await page.evaluate(() => {
      const types: string[] = [];
      Object.assign(window, { transitionTypes: types });
      const start = document.startViewTransition.bind(document);
      document.startViewTransition = (options) => {
        if (typeof options === 'object' && options && 'types' in options)
          types.push(...(options.types ?? []));
        return start(options);
      };
    });
    await page.keyboard.press('ControlOrMeta+k');
    await page
      .getByRole('search', { name: 'Search the board', exact: true })
      .getByRole('button', { name: 'Filter and sort', exact: true })
      .click();
    await page
      .getByRole('tablist', { name: 'Filter type' })
      .getByRole('tab', { name: 'Projects', exact: true })
      .click();
    await page
      .getByRole('region', { name: 'Filters and sort' })
      .getByRole('button', { name: /^Kitchen,/ })
      .click();
    await expect(column(page, 'Active')).toBeVisible();
    expect(
      await page.evaluate(
        () => (window as Window & { transitionTypes?: string[] }).transitionTypes,
      ),
    ).toEqual(['layout']);
    // The filter card stays open through the change.
    await expect(page.getByRole('region', { name: 'Filters and sort' })).toBeVisible();
    await expect
      .poll(() => lanes(page))
      .toEqual([
        'lane:backlog:ideas',
        'category:active',
        'lane:done:done',
        'lane:cancelled:cancelled',
      ]);
  });

  test('a card opens its task beside the board, from its own project', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await workspaceFixture(page);
    await card(page, 'Prune roses').click();
    const pane = page.getByLabel('Task', { exact: true });
    await expect(pane).toBeVisible();
    await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Prune roses');
    await expect(pane).toContainText('GDN-3');
    // A subtask added here belongs to the card's own project and opens as a new task.
    await pane.getByRole('button', { name: 'Add subtask', exact: true }).click();
    const title = pane.getByRole('textbox', { name: 'Task title' });
    await expect(title).toBeFocused();
    await page.keyboard.type('Sharpen the shears');
    await title.press('Enter');
    await expect(pane.getByRole('button', { name: 'Open parent GDN-3' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(title).toHaveValue('Prune roses');
    await expect(pane.getByRole('article', { name: /^GDN-\d+ Sharpen the shears$/ })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(pane).toHaveCount(0);
  });

  test('the open task lives in the URL here too: reload keeps it, Back closes it', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const fixture = await workspaceFixture(page);
    await card(page, 'Prune roses').click();
    const pane = page.getByLabel('Task', { exact: true });
    await expect(page).toHaveURL(new RegExp(`/w/${fixture.workspaceId}/board\\?.*task=`));
    await page.reload();
    await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Prune roses');
    await page.goBack();
    await expect(pane).toHaveCount(0);
    await expect(page).not.toHaveURL(/task=/);
  });
});

test.describe('phone', () => {
  test.skip(({ isMobile, browserName }) => !isMobile || browserName !== 'chromium', 'Touch input');

  test('swiping right over a workspace card turns to the previous lane instead of closing it', async ({
    page,
  }) => {
    const board = await workspaceFixture(page);
    const columns = page.getByRole('navigation', { name: 'Columns' });
    const touch = await finger(page);
    const beforeStatus = (await taskRow(page, board.headers, board.ids['Bake bread']!))?.status_id;
    const box = (await (await settled(card(page, 'Bake bread'))).boundingBox())!;
    const start = { x: box.x + 24, y: box.y + box.height / 2 };
    await touch.press(start, 30);
    await touch.move({ x: box.x + box.width - 24, y: start.y }, 250);
    await touch.lift();
    await expect(columns.getByRole('button', { name: /^Ideas,/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await page.waitForTimeout(400);
    expect((await taskRow(page, board.headers, board.ids['Bake bread']!))?.status_id).toBe(
      beforeStatus,
    );
  });

  test('the board pages through lanes and the move drawer follows the cards’ projects', async ({
    page,
  }) => {
    const board = await workspaceFixture(page);
    const columns = page.getByRole('navigation', { name: 'Columns' });
    // It opens on the first active column.
    await expect(columns.getByRole('button', { name: /^Active,/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const touch = await finger(page);
    // One Kitchen card: Kitchen's statuses.
    await touch.press(card(page, 'Bake bread'));
    await touch.lift();
    await expect(page.getByText('1 selected')).toBeVisible();
    await touch.tap(
      page
        .getByRole('toolbar', { name: 'Selected tasks' })
        .getByRole('button', { name: 'Change status' }),
    );
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Kitchen/Tasting']}"]`),
    ).toBeVisible();
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Garden/Doing']}"]`),
    ).toHaveCount(0);
    // A Garden card joins: the drawer offers both projects' columns.
    await touch.tap(card(page, 'Water tomatoes'));
    await expect(page.getByText('2 selected')).toBeVisible();
    await expect(
      page.locator(`[data-drop-status="${board.statusIds['Kitchen/Tasting']}"]`),
    ).toHaveCount(0);
    await expect(page.locator('[data-drop-status="category:active"]').last()).toBeVisible();
    await touch.tap(page.locator('[data-drop-status="lane:done:done"]').last());
    await expect
      .poll(async () => [
        (await taskRow(page, board.headers, board.ids['Bake bread']!))?.status_id,
        (await taskRow(page, board.headers, board.ids['Water tomatoes']!))?.status_id,
      ])
      .toEqual([board.statusIds['Kitchen/Done'], board.statusIds['Garden/Done']]);
    await columns.getByRole('button', { name: /^Done,/ }).click();
    await expect(columns.getByRole('button', { name: /^Done,/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(card(page, 'Water tomatoes')).toBeInViewport();
  });
});

test('the phone folds lanes from the flow track and remembers them', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(!isMobile && browserName !== 'firefox', 'Phone layout');
  if (!isMobile) await page.setViewportSize({ width: 412, height: 915 });
  await workspaceFixture(page);
  const columns = page.getByRole('navigation', { name: 'Columns' });
  const turn = async (name: string) => {
    const tab = columns.getByRole('button', { name: new RegExp(`^${name}, \\d+ tasks?$`) });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-current', 'page');
  };
  // Cancelled starts folded: a handle the pager skips, which opens it.
  const cancelled = columns.getByRole('button', { name: 'Expand Cancelled column, 1 task' });
  await expect(cancelled).toBeVisible();
  await turn('Done');
  await expect(card(page, 'Wash up')).toBeInViewport();
  // The fold control opens Open, Auto and Fold.
  await page.getByRole('button', { name: 'Folding for Done', exact: true }).click();
  const fold = page.getByRole('radio', { name: 'Fold', exact: true });
  // Bringing the rightmost choice into view must never pan the board into its offscreen drag targets.
  await fold.evaluate((button) => button.scrollIntoView({ inline: 'center' }));
  await fold.click();
  await expect(columns.getByRole('button', { name: 'Expand Done column, 2 tasks' })).toBeVisible();
  // The column before it takes its place, as nothing open follows it.
  await expect(columns.getByRole('button', { name: /^Active, 5 tasks$/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  // Once the pager has come to rest there, as a person would see it before tapping on.
  await expect(await settled(card(page, 'Bake bread'))).toBeInViewport({ ratio: 1 });
  await cancelled.click();
  await expect(columns.getByRole('button', { name: /^Cancelled, 1 task$/ })).toHaveAttribute(
    'aria-current',
    'page',
  );
  await expect(card(page, 'Flambé')).toBeInViewport();

  await page.reload();
  await expect(columns.getByRole('button', { name: 'Expand Done column, 2 tasks' })).toBeVisible({
    timeout: 30_000,
  });
  await turn('Cancelled');
  await expect(card(page, 'Flambé')).toBeInViewport();
});

test('the phone shows projects that share their statuses as one project board', async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, 'Phone layout');
  const board = await workspaceFixture(page);
  const orchard = await addOrchard(page, board);
  await choose(page, board, [board.projectIds.Garden!, orchard.projectId]);
  const columns = page.getByRole('navigation', { name: 'Columns' });
  await expect(columns.getByRole('button', { name: /^Doing, 3 tasks$/ })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole('button', { name: /^Backlog 2$/ })).toBeVisible();
  const touch = await finger(page);
  await touch.press(card(page, 'Water tomatoes'));
  await touch.lift();
  await expect(page.getByText('1 selected')).toBeVisible();
  await touch.tap(card(page, 'Net the cherries'));
  await expect(page.getByText('2 selected')).toBeVisible();
  await touch.tap(
    page
      .getByRole('toolbar', { name: 'Selected tasks' })
      .getByRole('button', { name: 'Change status' }),
  );
  await touch.tap(page.locator('[data-drop-status="lane:done:done"]').last());
  await expect
    .poll(async () => [
      (await taskRow(page, board.headers, board.ids['Water tomatoes']!))?.status_id,
      (await taskRow(page, board.headers, orchard.ids['Net the cherries']!))?.status_id,
    ])
    .toEqual([board.statusIds['Garden/Done'], orchard.statusIds.done]);
  await expect(columns.getByRole('button', { name: /^Doing, 1 task$/ })).toBeVisible();
});

test('the phone chooses projects from its search and keeps them', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Phone layout');
  await workspaceFixture(page);
  await page.getByRole('button', { name: 'Search all projects' }).click();
  await page.getByRole('button', { name: 'Filter and sort', exact: true }).click();
  await page
    .getByRole('tablist', { name: 'Filter type' })
    .getByRole('tab', { name: 'Projects', exact: true })
    .click();
  // Several can be chosen; this one keeps Garden alone.
  const kitchen = page.getByRole('button', { name: 'Kitchen, 6 tasks', exact: true });
  await page.getByRole('button', { name: 'Garden, 4 tasks', exact: true }).click();
  await kitchen.click();
  await expect(kitchen).toHaveAttribute('aria-pressed', 'true');
  await kitchen.click();
  await expect(kitchen).toHaveAttribute('aria-pressed', 'false');
  // Search is a page of the drawer, as on a project board, and stays open as the layout changes.
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  const columns = page.getByRole('navigation', { name: 'Columns' });
  // Garden's statuses alone all mirror, so Active turns into its Doing.
  await expect(columns.getByRole('button', { name: /^Tasting,/ })).toHaveCount(0);
  await expect(columns.getByRole('button', { name: /^Active,/ })).toHaveCount(0);
  await expect(columns.getByRole('button', { name: /^Doing, 2 tasks$/ })).toBeVisible();
  await expect(
    page.locator('header').getByRole('button', { name: 'Remove Garden filter' }),
  ).toBeVisible();
  await page.reload();
  await expect(columns.getByRole('button', { name: /^Doing, 2 tasks$/ })).toBeVisible({
    timeout: 30_000,
  });
  await expect(card(page, 'Bake bread')).toHaveCount(0);
});

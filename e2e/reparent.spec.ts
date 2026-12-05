import { expect, type Page, test } from '@playwright/test';
import { card, centre, fixture, settled, taskRow } from './board-helpers';

/** The open task's title, not one beneath it or closing. */
const title = (page: Page) =>
  page.getByLabel('Task', { exact: true }).getByRole('textbox', { name: 'Task title' });

async function openTask(page: Page, name: string) {
  await card(page, name).click();
  await expect(title(page)).toHaveValue(name);
}

async function moreAction(page: Page, name: string) {
  await page.getByRole('button', { name: 'More task actions', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

test('the task pane makes a task a subtask of another, and promotes it back', async ({ page }) => {
  const board = await fixture(page);
  const id = board.ids['Earlier position']!;
  await openTask(page, 'Earlier position');

  await moreAction(page, 'Make subtask of…');
  const parents = page.getByRole('listbox', { name: 'Parent tasks' });
  // Only top-level tasks of the project can take it: not a subtask, nor the task itself.
  await expect(parents.getByRole('option', { name: /Subtask in progress/ })).toHaveCount(0);
  await expect(parents.getByRole('option', { name: /Earlier position/ })).toHaveCount(0);
  await page.getByRole('combobox', { name: 'Find a parent task' }).fill('Review this');
  await parents.getByRole('option', { name: /Review this/ }).click();

  const breadcrumb = page.getByRole('navigation', { name: 'Task breadcrumb' });
  await expect(breadcrumb.getByRole('button', { name: /^Open parent BRD-/ })).toBeVisible();
  await expect
    .poll(async () => (await taskRow(page, board.headers, id))?.parent_id)
    .toBe(board.ids['Review this']);

  await moreAction(page, 'Promote to task');
  await expect(breadcrumb.getByRole('button', { name: /^Open parent/ })).toHaveCount(0);
  await expect.poll(async () => (await taskRow(page, board.headers, id))?.parent_id).toBeNull();
  // A task with subtasks of its own cannot be given a parent.
  await page.getByRole('button', { name: /^Back to/ }).click();
  await openTask(page, 'Board parent');
  await page.getByRole('button', { name: 'More task actions', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Make subtask of…', exact: true })).toHaveCount(0);
});

test('promoting the last open subtask out of its parent completes the parent', async ({ page }) => {
  const board = await fixture(page);
  await openTask(page, 'Board parent');
  await page
    .getByLabel('Task', { exact: true })
    .getByRole('article', { name: /Subtask in progress$/ })
    .click();
  await expect(title(page)).toHaveValue('Subtask in progress');
  await moreAction(page, 'Promote to task');
  await expect
    .poll(async () => {
      const promoted = await taskRow(page, board.headers, board.ids['Subtask in progress']!);
      const parent = await taskRow(page, board.headers, board.ids['Board parent']!);
      return [promoted?.parent_id, promoted?.status_id, parent?.status_id];
    })
    .toEqual([null, board.status('Build'), board.status('Done')]);
});

test.describe('desktop', () => {
  test.skip(({ isMobile }) => isMobile, 'A phone re-parents from the task’s own actions');

  test('a card held over the middle of another drops into it as a subtask', async ({ page }) => {
    const board = await fixture(page);
    // In the Compact held column the held card's own priority takes the column.
    await board.add('Second review', 'Review', 3, 'a1');
    const held = card(page, 'Later position');
    const target = card(page, 'Second review');
    // A held card holds sync back, so the new card has to be on the board first.
    await expect(target).toBeVisible();
    await settled(held);
    const start = await centre(held);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 4, start.y + 8, { steps: 4 });
    // Through the column it reorders as ever; only resting on a card's middle takes it there.
    const review = page.getByRole('region', { name: 'Review', exact: true });
    await page.mouse.move(...(Object.values(await centre(review)) as [number, number]), {
      steps: 12,
    });
    await page.waitForTimeout(400);
    const middle = await centre(await settled(target));
    await page.mouse.move(middle.x, middle.y, { steps: 6 });
    await page.mouse.move(middle.x + 2, middle.y + 1, { steps: 2 });
    await expect(target).toHaveAttribute('data-nest-target', '');
    await expect(page.getByText(/^Subtask of BRD-/)).toBeVisible();
    await page.mouse.up();
    await expect
      .poll(
        async () => (await taskRow(page, board.headers, board.ids['Later position']!))?.parent_id,
      )
      .toBe(board.ids['Second review']);
    // It is no longer a card of its own; its new parent counts it.
    await expect(held).toHaveCount(0);
    await expect(page.getByRole('button', { name: '0 of 1 subtasks done' })).toBeVisible();
  });

  test('a card carried past others is placed, never nested', async ({ page }) => {
    const board = await fixture(page);
    await board.add('Second review', 'Review', 3, 'a1');
    const held = card(page, 'Later position');
    const passed = card(page, 'Second review');
    await expect(passed).toBeVisible();
    await settled(held);
    const start = await centre(held);
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 4, start.y + 8, { steps: 4 });
    const review = page.getByRole('region', { name: 'Review', exact: true });
    const top = (await review.boundingBox())!;
    await page.mouse.move(top.x + top.width / 2, top.y + 60, { steps: 12 });
    await page.waitForTimeout(300);
    // Straight through the card's middle and past it, without resting there.
    const below = (await passed.boundingBox())!;
    await page.mouse.move(below.x + below.width / 2, below.y + below.height + 60, { steps: 12 });
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect
      .poll(async () => {
        const row = await taskRow(page, board.headers, board.ids['Later position']!);
        return [row?.status_id, row?.parent_id];
      })
      .toEqual([board.status('Review'), null]);
  });

  test('a subtask dragged out of its parent’s list onto a column becomes a task there', async ({
    page,
  }) => {
    const board = await fixture(page);
    await page.getByRole('button', { name: '1 of 2 subtasks done' }).click();
    const row = page.locator('[data-subtask-list] li[data-drag-root]', {
      hasText: 'Subtask in progress',
    });
    await expect(row).toBeVisible();
    const start = await centre(await settled(row));
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 8, start.y + 10, { steps: 4 });
    const review = page.getByRole('region', { name: 'Review', exact: true });
    const reviewBox = (await review.boundingBox())!;
    await page.mouse.move(reviewBox.x + reviewBox.width / 2, reviewBox.y + reviewBox.height / 2, {
      steps: 20,
    });
    await page.waitForTimeout(200);
    await page.mouse.up();
    await expect
      .poll(async () => {
        const task = await taskRow(page, board.headers, board.ids['Subtask in progress']!);
        return [task?.parent_id, task?.status_id];
      })
      .toEqual([null, board.status('Review')]);
    await expect(review.getByRole('article', { name: /Subtask in progress$/ })).toBeVisible();
    // Its parent's last open work left it, with one subtask done: it completes.
    await expect
      .poll(async () => (await taskRow(page, board.headers, board.ids['Board parent']!))?.status_id)
      .toBe(board.status('Done'));
  });
});

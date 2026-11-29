import { expect, test } from '@playwright/test';
import { fixture } from './board-helpers';
import { shapeRows } from './helpers';

test('finishing the last open subtask on its card completes the parent', async ({
  page,
  isMobile,
}) => {
  const account = await fixture(page);
  const parentId = account.ids['Board parent']!;
  const parent = page
    .getByRole('region', { name: 'Build', exact: true })
    .getByRole('article', { name: /Board parent$/ });
  await page.getByRole('button', { name: '1 of 2 subtasks done' }).click();
  await page.getByRole('button', { name: 'Status: Build. Change', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();

  // The server completes it, and the board hears of it over sync.
  await expect(parent).toHaveCount(0);
  await expect
    .poll(
      async () =>
        (await shapeRows(page.request, 'tasks', account.headers)).find(
          (task) => task.id === parentId,
        )?.status_id,
    )
    .toBe(account.status('Done'));
  await page
    .getByRole('button', { name: isMobile ? /done this week. Show closed tasks/ : /^Open closed,/ })
    .click();
  const closed = isMobile
    ? page.getByRole('dialog', { name: 'Closed', exact: true })
    : page.getByRole('complementary', { name: 'Closed', exact: true });
  await expect(closed.locator(`[data-card-id="${parentId}"]`)).toBeVisible();
});

test('a parent open in its pane shows that it completed, and stays open once reopened', async ({
  page,
}) => {
  const account = await fixture(page);
  await page.getByRole('article', { name: /Board parent$/ }).click();
  const pane = page.getByLabel('Task', { exact: true });
  await expect(pane.getByRole('textbox', { name: 'Task title' })).toHaveValue('Board parent');
  const controls = page.getByRole('toolbar', { name: 'Task controls', exact: true });
  await expect(controls.getByRole('button', { name: 'Status: Build. Change' })).toBeVisible();
  await pane.getByRole('button', { name: 'Status of Subtask in progress: Build. Change' }).click();
  await page.getByRole('menuitem', { name: 'Cancelled', exact: true }).click();
  await expect(controls.getByRole('button', { name: 'Status: Done. Change' })).toBeVisible();

  await page.getByRole('button', { name: 'More task actions', exact: true }).click();
  await page.getByRole('button', { name: 'Reopen task', exact: true }).click();
  await expect(controls.getByRole('button', { name: 'Status: Ideas. Change' })).toBeVisible();
  // A finished subtask changing again is not work finishing.
  await pane
    .getByRole('button', { name: 'Status of Subtask in progress: Cancelled. Change' })
    .click();
  const saved = page.waitForResponse(
    (response) =>
      response.request().method() === 'PATCH' &&
      response.url().endsWith(`/api/tasks/${account.ids['Subtask in progress']}`),
  );
  await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
  expect((await saved).status()).toBe(200);
  await expect(
    pane.getByRole('button', { name: 'Status of Subtask in progress: Done. Change' }),
  ).toBeVisible();
  const rows = await shapeRows(page.request, 'tasks', account.headers);
  expect(rows.find((task) => task.id === account.ids['Board parent'])?.status_id).toBe(
    account.status('Ideas'),
  );
  await expect(controls.getByRole('button', { name: 'Status: Ideas. Change' })).toBeVisible();
});

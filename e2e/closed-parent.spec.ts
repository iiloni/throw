import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { fixture, taskRow, workspaceFixture } from './board-helpers';

/** A card in a column, by the end of its accessible name. */
const cardIn = (page: Page, column: string, title: string) =>
  page
    .getByRole('region', { name: column, exact: true })
    .getByRole('article', { name: new RegExp(`${title}$`) });

// THR-288: open work under a done or cancelled parent stands as a card of its own, so it is
// never found only in a closed card's subtask list.
test('an open subtask of a closed parent is a card of its own in its status', async ({ page }) => {
  const board = await fixture(page);
  const epic = await board.add('Shipped epic', 'Done');
  await board.add('Follow-up work', 'Build', 3, 'a0', epic);

  const followUp = cardIn(page, 'Build', 'Follow-up work');
  await expect(followUp).toBeVisible();
  // It names its closed parent, which opens from the pill.
  const mark = followUp.getByRole('button', { name: /^Subtask of BRD-\d+ Shipped epic\./ });
  await expect(mark).toHaveText('Shipped epic');
  await page.screenshot({ path: test.info().outputPath('closed-parent.png') });

  // The parent reopened, its subtask goes back under it.
  const reopened = await page.request.patch(`/api/tasks/${epic}`, {
    headers: board.headers,
    data: {
      changeId: randomUUID(),
      changes: { statusId: { before: board.status('Done'), after: board.status('Build') } },
    },
  });
  expect(reopened.status()).toBe(200);
  await expect(followUp).toHaveCount(0);
  await expect(cardIn(page, 'Build', 'Shipped epic')).toBeVisible();
  expect((await taskRow(page, board.headers, epic))?.status_id).toBe(board.status('Build'));
});

test('the workspace board keeps an open subtask of a closed parent in its column', async ({
  page,
}) => {
  const board = await workspaceFixture(page);
  const response = await page.request.post('/api/tasks', {
    headers: board.headers,
    data: {
      id: randomUUID(),
      projectId: board.projectIds.Kitchen,
      title: 'Dry the pans',
      statusId: board.statusIds['Kitchen/Doing'],
      priority: 3,
      position: 'a0',
      parentId: board.ids['Wash up'],
      description: null,
      descriptionVersion: null,
    },
  });
  expect(response.status()).toBe(201);
  const pans = cardIn(page, 'Active', 'Dry the pans');
  await expect(pans).toBeVisible();
  await expect(pans.getByRole('button', { name: /^Subtask of KIT-\d+ Wash up\./ })).toBeVisible();
});

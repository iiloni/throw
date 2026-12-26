import { randomUUID } from 'node:crypto';
import { card, workspaceFixture } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT } from './helpers';

const switcher = (page: Page) => page.getByRole('dialog', { name: 'Projects', exact: true });
const title = (page: Page) =>
  page.getByRole('button', { name: 'Switch project or workspace', exact: true });

/** Opens the board settings of the board on screen: the switcher's view on a phone. */
async function phoneBoardSettings(page: Page) {
  await title(page).click();
  await switcher(page).getByRole('button', { name: 'Board settings', exact: true }).click();
  return page.getByRole('dialog', { name: 'Board settings', exact: true });
}

/** The workspace's two boards, Kitchen and Garden, each with a subtask under one of its cards. */
async function subtaskFixture(page: Page) {
  const { headers, workspaceId, ids, statusIds, projectIds } = await workspaceFixture(page);
  for (const [projectId, title, statusId, parentId] of [
    [projectIds.Kitchen, 'Knead the dough', statusIds['Kitchen/Doing'], ids['Bake bread']],
    [projectIds.Garden, 'Stake the vines', statusIds['Garden/Doing'], ids['Water tomatoes']],
  ]) {
    const created = await page.request.post('/api/tasks', {
      headers,
      data: {
        id: randomUUID(),
        projectId,
        title,
        statusId,
        priority: 3,
        position: 'a1',
        parentId,
        description: null,
        descriptionVersion: null,
      },
    });
    expect(created.status()).toBe(201);
  }
  return {
    workspaceId,
    projectIds,
    kitchen: `/w/${workspaceId}/p/${projectIds.Kitchen}?view=board`,
    garden: `/w/${workspaceId}/p/${projectIds.Garden}?view=board`,
    kneading: card(page, 'Knead the dough'),
    staking: card(page, 'Stake the vines'),
  };
}

test('a project board sets subtasks as cards for itself, and resets to the default', async ({
  page,
  isMobile,
}, info) => {
  const { workspaceId, projectIds, kitchen, kneading } = await subtaskFixture(page);
  await page.goto(kitchen);
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(kneading).toHaveCount(0);

  // Set for Kitchen alone: from the switcher's board settings on a phone, project settings on
  // a desktop, both opening on This board.
  const settings = isMobile
    ? await phoneBoardSettings(page)
    : page.getByRole('region', { name: 'Board', exact: true });
  if (!isMobile) {
    await page.goto(`/w/${workspaceId}/p/${projectIds.Kitchen}/settings`);
    await expect(settings).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  }
  await expect(settings.getByRole('button', { name: 'This board', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const cards = settings.getByRole('switch', { name: 'Subtasks as cards', exact: true });
  await expect(cards).toHaveAttribute('aria-checked', 'false');
  await cards.click();
  await expect(cards).toHaveAttribute('aria-checked', 'true');
  const reset = settings.getByRole('button', {
    name: 'Reset Subtasks as cards to the default',
    exact: true,
  });
  await expect(reset).toBeVisible();
  await page.screenshot({ path: info.outputPath('board-own-setting.png') });
  // The default is left as it was.
  await settings.getByRole('button', { name: 'Default', exact: true }).click();
  await expect(cards).toHaveAttribute('aria-checked', 'false');
  await expect(reset).toHaveCount(0);
  await settings.getByRole('button', { name: 'This board', exact: true }).click();
  await expect(reset).toBeVisible();
  if (isMobile) {
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(switcher(page)).toHaveCount(0);
  } else {
    await page.goto(kitchen);
  }
  await expect(kneading).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  // Reset, after a reload, Kitchen follows the default again.
  await page.goto(kitchen);
  await expect(kneading).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  if (isMobile) {
    const again = await phoneBoardSettings(page);
    await again
      .getByRole('button', { name: 'Reset Subtasks as cards to the default', exact: true })
      .click();
    await expect(again.getByRole('switch', { name: 'Subtasks as cards' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  } else {
    await page.goto(`/w/${workspaceId}/p/${projectIds.Kitchen}/settings`);
    await reset.click();
    await expect(cards).toHaveAttribute('aria-checked', 'false');
    await page.goto(kitchen);
  }
  await expect(card(page, 'Bake bread')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(kneading).toHaveCount(0);
});

test('other boards follow the default while a project board shows subtasks as cards', async ({
  page,
  isMobile,
}) => {
  const { workspaceId, projectIds, kitchen, garden, kneading, staking } =
    await subtaskFixture(page);
  // What switching it on for this board stores on the device.
  await page.evaluate(async (projectId) => {
    const settings = await import(/* @vite-ignore */ '/src/components/Board/boardSettings.ts');
    settings.setBoardSetting(projectId, 'subtasksAsCards', true);
  }, projectIds.Kitchen);
  await page.goto(kitchen);
  await expect(kneading).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  await page.goto(garden);
  await expect(card(page, 'Water tomatoes')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(staking).toHaveCount(0);
  await page.goto(`/w/${workspaceId}/board`);
  await expect(card(page, 'Water tomatoes')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(card(page, 'Bake bread')).toBeVisible();
  await expect(kneading).toHaveCount(0);
  await expect(staking).toHaveCount(0);
  if (isMobile) {
    // The workspace board's settings are the default's alone.
    const shared = await phoneBoardSettings(page);
    await expect(shared.getByRole('switch', { name: 'Subtasks as cards' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    await expect(shared.getByRole('button', { name: 'This board', exact: true })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }
});

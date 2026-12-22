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

test('a project board sets subtasks as cards for itself while other boards follow the default', async ({
  page,
  isMobile,
}, info) => {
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
  const kitchen = `/w/${workspaceId}/p/${projectIds.Kitchen}?view=board`;
  const garden = `/w/${workspaceId}/p/${projectIds.Garden}?view=board`;
  const kneading = card(page, 'Knead the dough');
  const staking = card(page, 'Stake the vines');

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

  // Another project's board and the workspace board follow the default, after a reload too.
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

  // Reset, Kitchen follows the default again.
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

import { expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp, switcherItem } from './helpers';

const field = (page: Page) => page.getByRole('textbox', { name: 'Instructions for AI agents' });

async function addProject(page: Page, name: string, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    await (await switcherItem(page, 'New project')).click();
  } else await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name, {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

async function openWorkspaceSettings(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    await (await switcherItem(page, 'Workspace settings', { workspace: true })).click();
  } else {
    await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Workspace settings', exact: true }).click();
    // Once closed it gives the focus back to its button, which would take it from a field.
    await expect(page.getByRole('menu')).toHaveCount(0);
  }
  await expect(page).toHaveURL(/\/w\/[^/]+\/settings$/);
  await expect(page.getByRole('heading', { name: 'Workspace', exact: true })).toBeVisible();
}

/** A page of the unified settings list, in the group called `group`. */
async function openSettingsPage(page: Page, group: string, name: string, isMobile: boolean) {
  if (isMobile) await page.getByRole('button', { name: /^Settings page: / }).click();
  await page
    .getByRole('navigation', { name: 'Settings pages' })
    .getByRole('region', { name: group, exact: true })
    .getByRole('link', { name, exact: true })
    .click();
  if (isMobile) await expect(page.getByRole('dialog')).toHaveCount(0);
}

test('workspace and project instructions are edited in settings, saved and kept apart', async ({
  page,
  isMobile,
}) => {
  const { headers } = await signUp(page);
  const stored = async (shape: 'workspaces' | 'projects') =>
    (await shapeRows(page.request, shape, headers)).map((row) => row.instructions);
  await addProject(page, 'Workshop', isMobile);

  await openWorkspaceSettings(page, isMobile);
  await expect(field(page)).toHaveValue('');
  await expect(page.getByText('0 / 8,000', { exact: true })).toBeVisible();
  await field(page).fill('# Flow\n\nMove a task to Review when its PR opens.');
  await expect(page.getByText('Saves when you leave the field.')).toBeVisible();
  // Leaving the page is leaving the field.
  await openSettingsPage(page, 'Workshop', 'General', isMobile);
  await expect
    .poll(() => stored('workspaces'))
    .toEqual(['# Flow\n\nMove a task to Review when its PR opens.']);
  expect(await stored('projects')).toEqual([null]);

  const section = page.getByRole('region', { name: 'AI workflow instructions', exact: true });
  await expect(section).toContainText('Added after the workspace’s instructions');
  await expect(field(page)).toHaveValue('');
  await field(page).fill('  Sand before painting.  ');
  await field(page).blur();
  await expect(field(page)).toHaveValue('Sand before painting.');
  await expect.poll(() => stored('projects')).toEqual(['Sand before painting.']);

  await page.reload();
  await expect(field(page)).toHaveValue('Sand before painting.', { timeout: APP_LOAD_TIMEOUT });
  await section.getByRole('link', { name: 'workspace’s instructions' }).click();
  await expect(page).toHaveURL(/\/w\/[^/]+\/settings$/);
  await expect(field(page)).toHaveValue('# Flow\n\nMove a task to Review when its PR opens.');

  // The text never widens the page.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );

  // Escape returns to the saved text; emptying it clears it.
  await field(page).fill('Not this');
  await field(page).press('Escape');
  await expect(field(page)).toHaveValue(/^# Flow/);
  await field(page).fill('');
  await field(page).blur();
  await expect.poll(() => stored('workspaces')).toEqual([null]);
  expect(await stored('projects')).toEqual(['Sand before painting.']);
});

test('text over the limit says how much to remove and is not saved', async ({ page, isMobile }) => {
  const { headers } = await signUp(page);
  await addProject(page, 'Workshop', isMobile);
  await openWorkspaceSettings(page, isMobile);
  await field(page).fill('a'.repeat(8_002));
  await expect(page.getByRole('alert')).toHaveText('Too long to save. Remove 2 characters.');
  await expect(page.getByText('8,002 / 8,000', { exact: true })).toBeVisible();
  // Long text scrolls inside the field, so what is under it stays in reach.
  const height = await field(page).evaluate((element) => element.clientHeight);
  expect(height).toBeLessThanOrEqual((page.viewportSize()?.height ?? 0) * 0.6 + 1);
  await field(page).blur();
  await expect(field(page)).toHaveValue('a'.repeat(8_002));
  // Neither on the device, where a write shows at once, nor on the server.
  const { workspaceId } = /\/w\/(?<workspaceId>[^/]+)\/settings$/.exec(page.url())!.groups!;
  expect(
    await page.evaluate(
      async (id) =>
        (await import('/src/lib/collections.ts')).workspacesCollection.get(id)?.instructions,
      workspaceId!,
    ),
  ).toBeNull();
  expect((await shapeRows(page.request, 'workspaces', headers))[0]?.instructions).toBeNull();
  await field(page).fill('a'.repeat(8_000));
  await expect(page.getByRole('alert')).toHaveCount(0);
  await field(page).blur();
  await expect
    .poll(async () => (await shapeRows(page.request, 'workspaces', headers))[0]?.instructions)
    .toBe('a'.repeat(8_000));
});

test('workspace settings rename the workspace', async ({ page, isMobile }) => {
  const { headers } = await signUp(page);
  await addProject(page, 'Workshop', isMobile);
  await openWorkspaceSettings(page, isMobile);
  const name = page.getByLabel('Workspace name', { exact: true });
  await name.fill('Studio');
  await name.press('Enter');
  await expect
    .poll(async () => (await shapeRows(page.request, 'workspaces', headers))[0]?.name)
    .toBe('Studio');
  await page.reload();
  await expect(name).toHaveValue('Studio', { timeout: APP_LOAD_TIMEOUT });
});

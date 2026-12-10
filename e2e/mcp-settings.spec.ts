import { expect, test } from '@playwright/test';
import { APP_LOAD_TIMEOUT, signUp } from './helpers';

test('create a workspace MCP token, reveal it once, rename it and revoke it in Settings', async ({
  page,
  isMobile,
}) => {
  await signUp(page);
  await page.goto('/settings/general');

  if (isMobile) {
    await page.getByRole('button', { name: 'Settings page: General' }).click();
  }
  await page.getByRole('link', { name: 'MCP access' }).click({ timeout: APP_LOAD_TIMEOUT });
  await expect(page).toHaveURL(/\/settings\/mcp$/);
  await expect(page.getByText('No MCP tokens')).toBeVisible();
  await expect(page.getByText(/\/api\/mcp$/)).toBeVisible();
  await page.getByRole('button', { name: 'Create token', exact: true }).click();

  const form = page.getByRole('dialog', { name: 'Create MCP token' });
  await expect(form.getByLabel('Token name')).toBeFocused();
  await form.getByLabel('Token name').fill('Review agent');
  await expect(form.getByRole('option', { name: 'Personal' })).toBeAttached();
  await form.getByRole('button', { name: 'Create token' }).click();

  const reveal = page.getByRole('dialog', { name: 'Copy your token' });
  const secret = reveal.getByRole('textbox', { name: 'MCP token' });
  await expect(secret).toHaveValue(/^throw_mcp_[\w-]{43}$/);
  await expect(secret).toBeFocused();
  await reveal.getByRole('button', { name: 'Done' }).click();
  await expect(reveal).toBeHidden();
  await expect(page.getByRole('button', { name: 'Rename Review agent' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'MCP token' })).toHaveCount(0);

  await page.getByRole('button', { name: 'Rename Review agent' }).click();
  const rename = page.getByRole('dialog', { name: 'Rename MCP token' });
  const name = rename.getByLabel('Token name');
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('Review agent');
  await name.press('Escape');
  await expect(rename).toBeHidden();
  await page.getByRole('button', { name: 'Rename Review agent' }).click();
  await expect(name).toBeFocused();
  // The name arrives selected, so typing replaces it.
  await name.pressSequentially('Release agent');
  await expect(name).toHaveValue('Release agent');
  await name.press('Enter');
  await expect(rename).toBeHidden();
  await expect(page.getByRole('button', { name: 'Rename Release agent' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Rename Review agent' })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Rename Release agent' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  await page.getByRole('button', { name: 'Revoke Release agent' }).click();
  await page
    .getByRole('dialog', { name: 'Revoke MCP token' })
    .getByRole('button', { name: 'Revoke token' })
    .click();
  await expect(page.getByText('No MCP tokens')).toBeVisible();
  await page.reload();
  await expect(page.getByText('No MCP tokens')).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('MCP tokens stay reachable when their inventory request fails', async ({ page, isMobile }) => {
  await signUp(page);
  await page.route(
    '**/api/mcp-tokens',
    async (route) => {
      await route.fulfill({ status: 503, json: { error: 'Temporarily unavailable' } });
    },
    { times: 1 },
  );
  await page.goto('/settings/general');
  if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
  await page.getByRole('link', { name: 'MCP access' }).click({ timeout: APP_LOAD_TIMEOUT });
  await expect(page.getByText('Could not load MCP tokens')).toBeVisible();
  await page.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByText('No MCP tokens')).toBeVisible();
});

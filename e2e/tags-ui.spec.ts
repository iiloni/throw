import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp } from './helpers';

// Only the development server has the workshop.
test('tag workshop manages a real tree and both task roles with touch and keyboard controls', {
  tag: '@development',
}, async ({ page, isMobile }) => {
  test.setTimeout(120_000);
  const account = await signUp(page);
  // The shell heading can paint before its initial workspace redirect finishes.
  await expect(page).toHaveURL(/\/w\/[^/?]+$/, { timeout: APP_LOAD_TIMEOUT });
  await page.goto('/prototype/tags');
  await page.getByRole('button', { name: 'Create example project' }).click();
  const picker = page.getByRole('region', { name: 'Choose task tags' });
  const primaryBadge = picker.getByRole('group', { name: 'Primary tag' });
  // The group also lists a root's children; the badge morphs between names, measuring each in
  // a hidden copy first.
  const primaryName = (name: string) =>
    primaryBadge.locator('.glass-badge').getByText(name, { exact: true }).filter({ visible: true });
  await expect(primaryName('Mobile')).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(picker.getByRole('checkbox', { name: 'Research', exact: true })).toBeChecked();
  const badge = page
    .getByRole('button', { name: 'Product / Features / Mobile', exact: true })
    .first();
  if (isMobile) {
    await badge.tap();
    await expect(page.getByRole('tooltip')).toHaveText('Product / Features / Mobile');
    // Observe past Radix's 300 ms pointer-leave grace period after a real finger lifts.
    await page.waitForTimeout(500);
    await expect(page.getByRole('tooltip')).toBeVisible();
    await badge.tap();
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await picker.getByRole('checkbox', { name: 'Product', exact: true }).tap();
  } else {
    await page.keyboard.press('Tab');
    await badge.focus();
    await expect(page.getByRole('tooltip')).toHaveText('Product / Features / Mobile');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('tooltip')).toHaveCount(0);
    await picker.getByRole('checkbox', { name: 'Product', exact: true }).check();
  }
  await picker.getByRole('button', { name: 'Amber: Research', exact: true }).click();
  await expect(primaryName('Research')).toBeVisible();
  // A primary may be secondary too; both roles survive independently.
  await expect(picker.getByRole('checkbox', { name: 'Research', exact: true })).toBeChecked();
  // Research has children, so picking it opens them.
  await picker.getByRole('button', { name: 'Back from Research' }).click();
  await picker.getByRole('button', { name: 'Tags without a color' }).click();
  await picker.getByRole('button', { name: 'Accessibility', exact: true }).click();
  await expect(picker.getByRole('button', { name: 'Accessibility', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await picker.getByRole('button', { name: 'Back to colors' }).click();
  await picker.getByRole('button', { name: 'No color tag' }).click();
  await expect(picker.getByRole('button', { name: 'No color tag' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  const manager = page.getByRole('region', { name: 'Manage project tags' });
  await manager.getByRole('button', { name: 'New tag', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New tag', exact: true });
  await dialog.getByRole('textbox', { name: 'Name', exact: true }).fill('Quality');
  await dialog.getByRole('button', { name: 'Blue', exact: true }).click();
  await dialog.getByRole('button', { name: 'Save tag' }).click();
  const edit = manager.getByRole('button', { name: 'Edit Quality', exact: true });
  await expect(edit).toBeVisible();
  await edit.click();
  const editing = page.getByRole('dialog', { name: 'Edit tag', exact: true });
  await editing.getByRole('textbox', { name: 'Name', exact: true }).fill('Quality checks');
  // The parent list is Throw's own, not the system's: beside the field on desktop, and in
  // place under it in the drawer on a phone.
  await editing.getByRole('button', { name: 'Parent tag Top level', exact: true }).click();
  const parents = isMobile ? editing : page.getByRole('dialog', { name: 'Parent tag' });
  await parents.getByRole('combobox', { name: 'Search tags' }).fill('product / feat');
  // A path finds the branch as well as the tag, the tag itself first.
  await expect(parents.getByRole('option')).toHaveText([/^Features/, /^Mobile/]);
  await parents.getByRole('option', { name: /^Features/ }).click();
  await expect(
    editing.getByRole('button', { name: 'Parent tag Features', exact: true }),
  ).toBeFocused();
  await editing.getByRole('button', { name: 'Save tag' }).click();
  await expect(
    manager.getByRole('button', { name: 'Edit Product / Features / Quality checks', exact: true }),
  ).toBeVisible();
  await picker.getByRole('textbox', { name: 'Find tags' }).fill('Quality');
  const quality = picker.getByRole('checkbox', {
    name: 'Product / Features / Quality checks',
    exact: true,
  });
  await quality.check();
  await expect(quality).toBeChecked();
  // The color picker reaches it through its root's children.
  await picker.getByRole('button', { name: 'Teal: Product', exact: true }).click();
  await picker.getByRole('button', { name: 'Product / Features', exact: true }).click();
  await picker
    .getByRole('button', { name: 'Product / Features / Quality checks', exact: true })
    .click();
  await expect(primaryName('Quality checks')).toBeVisible();
  if (!isMobile) {
    // A nested tag shows its own name; its hint gives the path.
    await primaryName('Quality checks').hover();
    await expect(page.getByRole('tooltip')).toHaveText('Product / Features / Quality checks');
  }
  await picker.getByRole('textbox', { name: 'Find tags' }).fill('');
  await manager.getByRole('button', { name: 'Delete Quality checks', exact: true }).click();
  await page
    .getByRole('dialog', { name: 'Delete Quality checks?' })
    .getByRole('button', { name: 'Delete tag', exact: true })
    .click();
  await expect(
    manager.getByRole('button', { name: 'Edit Product / Features / Quality checks', exact: true }),
  ).toHaveCount(0);
  await expect
    .poll(async () =>
      (await shapeRows(page.request, 'tags', account.headers)).some(
        (row) => row.name === 'Quality checks',
      ),
    )
    .toBe(false);
  await page.getByRole('button', { name: 'Switch theme' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // Closing a form with Escape restores focus to its opener.
  await manager.getByRole('button', { name: 'New tag', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'New tag', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'New tag', exact: true })).toHaveCount(0);
  await expect(manager.getByRole('button', { name: 'New tag', exact: true })).toBeFocused();
});

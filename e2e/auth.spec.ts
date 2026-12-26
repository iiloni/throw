import { expect, test } from './fixtures';
import { APP_LOAD_TIMEOUT, createAccount, signUp } from './helpers';

test('creating an account opens its first workspace', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login\?/, { timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('button', { name: 'Need an account? Sign up' }).click();
  await page.getByLabel('Email').fill(`e2e-${crypto.randomUUID()}@example.com`);
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Broken on purpose' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

test('signing in again returns to the page that was asked for', async ({ page, isMobile }) => {
  // Where signing in returns to is the router's doing. The test above signs up on both layouts.
  test.skip(isMobile, 'Sign-in redirects do not depend on the layout.');
  const { email } = await signUp(page);
  await page.goto('/settings/account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page).toHaveURL(/\/login$/);

  await page.goto('/settings/account');
  await expect(page).toHaveURL(/\/login\?/);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('wrongpassword');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('Invalid email or password', { exact: true })).toBeVisible();

  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

test('signing in never leads to another site', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Sign-in redirects do not depend on the layout.');
  const { email } = await createAccount(page.request);
  const visited: string[] = [];
  await page.route('https://elsewhere.example/**', async (route) => {
    visited.push(route.request().url());
    await route.fulfill({ contentType: 'text/html', body: 'Elsewhere' });
  });
  // Under an account's number, what follows is no longer the start of the address.
  const base = new URL(test.info().project.use.baseURL ?? '');
  const elsewhere = '/u/1//elsewhere.example/settings';
  await page.goto(`/login?${new URLSearchParams({ redirect: elsewhere })}`);
  await page.getByLabel('Email').fill(email, { timeout: APP_LOAD_TIMEOUT });
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForURL((url) => url.pathname !== '/login', { timeout: APP_LOAD_TIMEOUT });
  expect(new URL(page.url()).origin).toBe(base.origin);
  expect(visited).toEqual([]);
});

import { codeOf } from './builds';
import { expect, test } from './fixtures';
import { signUp } from './helpers';

// Firefox cancels a page's requests as soon as it starts to leave. The router took a route's
// cancelled code for a missing file and reloaded the page, which cancelled the leaving instead
// (patches/@tanstack__react-router). Chromium cancels them only once the next page arrives.
test('leaving while a page’s code is loading reaches the next page', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Leaving a page is the same in every layout.');
  await signUp(page);
  let requested = () => {};
  const loading = new Promise<void>((resolve) => {
    requested = resolve;
  });
  // Never answered, so the code is still on its way when the page leaves.
  await page.route(codeOf('/src/routes/_app/settings/general.tsx', 'general'), () => requested());
  await page.evaluate(() => window.history.pushState({}, '', '/settings/general'));
  await loading;
  await page.goto('/icon.svg');
  await expect(page).toHaveURL(/\/icon\.svg$/);
});

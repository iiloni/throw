import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, signUp, switcherItem, waitForShapeRow } from './helpers';
import { cutOffServer } from './server-connection';

async function contrast(
  locator: Locator,
  ink: 'color' | 'borderColor' | 'backgroundColor',
  surface: 'self' | 'page',
) {
  return locator.evaluate(
    (element, { ink, surface }) => {
      const canvas = document.createElement('canvas');
      const context = canvas.getContext('2d')!;
      const luminance = (color: string) => {
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((channel) => {
          const value = channel / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return r! * 0.2126 + g! * 0.7152 + b! * 0.0722;
      };
      const style = getComputedStyle(element);
      const foreground = luminance(style[ink]);
      const background = luminance(
        getComputedStyle(surface === 'self' ? element : document.body).backgroundColor,
      );
      return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
    },
    { ink, surface },
  );
}

/** The selected surface on desktop, or the board tray's primary action on a phone. */
async function paintedWithToken(
  locator: Locator,
  token: '--accent' | '--brand' | '--card' | '--segment' | '--tint' = '--accent',
) {
  return locator.evaluate((element, token) => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = `var(${token})`;
    // Inside the element, so a token it sets for itself (a project's tint) resolves as it does.
    element.append(probe);
    const expected = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(element).backgroundColor === expected;
  }, token);
}

async function openPhoneMenu(page: Page) {
  await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
}

async function addProject(page: Page, name: string, phone: boolean) {
  if (phone) {
    await openPhoneMenu(page);
    await (await switcherItem(page, 'New project')).click();
  } else await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByLabel('Project name', { exact: true }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(name);
}

async function checkControlContrast(page: Page) {
  const primary = page.getByRole('button', { name: 'Sign in', exact: true });
  const link = page.getByRole('button', { name: 'Need an account? Sign up' });
  expect(await contrast(primary, 'color', 'self')).toBeGreaterThanOrEqual(4.5);
  expect(await contrast(link, 'color', 'page')).toBeGreaterThanOrEqual(4.5);
  await primary.hover();
  await primary.evaluate(async (element) => {
    // Flush the hover style before waiting for its color transition's painted result.
    getComputedStyle(element).backgroundColor;
    await Promise.allSettled(element.getAnimations().map((animation) => animation.finished));
  });
  expect(await contrast(primary, 'color', 'self')).toBeGreaterThanOrEqual(4.5);
  await page.keyboard.press('Tab');
  const email = page.getByRole('textbox', { name: 'Email', exact: true });
  await expect(email).toBeFocused();
  await expect.poll(() => contrast(email, 'borderColor', 'page')).toBeGreaterThanOrEqual(3);
}

test('brand surfaces preserve artwork, contrast and usable layout on light and dark themes', async ({
  page,
  isMobile,
}, info) => {
  test.info().annotations.push({
    type: 'browser',
    description: page.context().browser()?.version() ?? 'unknown',
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    if (!localStorage.getItem('throw-theme')) localStorage.setItem('throw-theme', '"light"');
  });
  await page.goto('/login');
  const brand = page.getByRole('img', { name: 'Throw', exact: true });
  await expect(brand).toHaveAttribute(
    'src',
    '/wordmarks/throw-lockup-horizontal-stable-dark-small.svg',
  );
  await expect(brand).toHaveCount(1);
  await expect(page.getByRole('heading', { name: 'Throw', exact: true })).toHaveCount(1);
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute(
    'href',
    '/dev/favicon-mark.svg',
  );
  await expect
    .poll(() =>
      brand.evaluate(
        (image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
      ),
    )
    .toBe(true);
  await checkControlContrast(page);
  await page.screenshot({ path: info.outputPath('login-light.png') });

  // A stored preference must win over the OS, and a reload must paint the right ink.
  await page.evaluate(() => localStorage.setItem('throw-theme', '"dark"'));
  await page.reload();
  await expect(brand).toHaveAttribute(
    'src',
    '/wordmarks/throw-lockup-horizontal-stable-light-small.svg',
  );
  await checkControlContrast(page);
  await page.screenshot({ path: info.outputPath('login-dark.png') });

  await page.goto('/setup');
  await expect(brand).toHaveAttribute(
    'src',
    '/wordmarks/throw-lockup-stacked-stable-light-small.svg',
  );
  await expect(page.getByRole('button', { name: 'Connect', exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('setup-dark.png') });

  await signUp(page);
  await page.evaluate(() => localStorage.setItem('throw-theme', '"dark"'));
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Personal' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  // The rail carries the brand; the phone layout has no rail and names the workspace instead.
  if (isMobile) await expect(brand).toHaveCount(0);
  else {
    const rail = page.getByRole('complementary', { name: 'Navigation rail', exact: true });
    await expect(rail.getByRole('img', { name: 'Throw', exact: true })).toHaveAttribute(
      'src',
      '/wordmarks/throw-lockup-horizontal-stable-light-micro.svg',
    );
    await expect(brand).toHaveCount(1);
    await page.getByRole('button', { name: 'Collapse navigation', exact: true }).click();
    await expect(brand).toHaveAttribute('src', '/favicon-mark.svg');
    await expect
      .poll(() =>
        brand.evaluate(
          (image) => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
        ),
      )
      .toBe(true);
    // The mark shares the collapsed rail's icon column: Settings' icon, not its row, whose
    // centre is only on the column while the row is the width of a rail without borders.
    await expect
      .poll(async () => {
        const mark = await brand.boundingBox();
        const settings = await page
          .getByRole('link', { name: 'Settings', exact: true })
          .locator('svg')
          .boundingBox();
        return Math.abs(mark!.x + mark!.width / 2 - (settings!.x + settings!.width / 2));
      })
      .toBeLessThan(1);
    await page.screenshot({ path: info.outputPath('shell-collapsed-dark.png') });
    await page.getByRole('button', { name: 'Expand navigation', exact: true }).click();
    await expect(brand).toHaveAttribute(
      'src',
      '/wordmarks/throw-lockup-horizontal-stable-light-micro.svg',
    );
  }

  await addProject(page, 'Brand check', isMobile);
  const selected = isMobile
    ? page.getByRole('button', { name: 'New task', exact: true })
    : page
        .getByRole('navigation', { name: 'Projects', exact: true })
        .getByRole('link', { name: 'Brand check', exact: true });
  // The open project's row takes the project's own tint, as its icon takes its color.
  await expect.poll(() => paintedWithToken(selected, isMobile ? '--brand' : '--tint')).toBe(true);
  expect(await contrast(selected, 'color', 'self')).toBeGreaterThanOrEqual(4.5);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath('shell-dark.png') });

  if (isMobile) {
    await openPhoneMenu(page);
    await (await switcherItem(page, 'Settings')).click();
  } else {
    const settings = page.getByRole('link', { name: 'Settings', exact: true });
    await settings.click();
    await expect.poll(() => paintedWithToken(settings)).toBe(true);
    // Selection moves with the route: the project left behind returns to the neutral rail.
    await expect.poll(() => paintedWithToken(selected, '--tint')).toBe(false);
  }
  // The chosen theme sits on a raised pill, as Catch's theme picker has it. In dark mode the
  // pill is lighter than the page and its track, not the darker card colour (THR-248).
  const theme = page
    .getByRole('button', { name: 'Dark', exact: true, pressed: true })
    .locator('[data-slot="theme-indicator"]');
  await expect.poll(() => paintedWithToken(theme, '--segment')).toBe(true);
  expect(await contrast(theme, 'color', 'self')).toBeGreaterThanOrEqual(4.5);
  expect(await contrast(theme, 'backgroundColor', 'page')).toBeGreaterThanOrEqual(1.5);
  await page.screenshot({ path: info.outputPath('settings-dark.png') });

  // Sync feedback and the board controls must fit a narrow phone.
  await page.setViewportSize({ width: 320, height: 800 });
  // Development has no service worker: keep artwork/code reachable and block the API,
  // as the repository's offline tests do. Production precaches every fallback asset.
  // The outbox sends in order and holds each write until its transaction streams back, so
  // the earlier project must arrive first or the offline write waits behind it as "Saving…".
  await waitForShapeRow(page, 'projects', 'Brand check');
  await cutOffServer(page);
  await addProject(page, 'Offline brand check', true);
  await expect(page.getByRole('status')).toContainText('Offline');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath('header-offline-narrow.png') });
});

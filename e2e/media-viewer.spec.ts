import { attach, openTask, picture, type Sample, section } from './attachment-helpers';
import { centre, finger } from './board-helpers';
import { expect, type Page, test } from './fixtures';
import { shapeRows, waitForCommentsSync } from './helpers';

// The full-screen viewer for photos, videos and audio of a task, in both layouts.
test.beforeEach(() => test.slow());

const viewer = (page: Page) => page.locator('[data-media-viewer]');
const photo = (page: Page) => viewer(page).locator('[data-slide]:not([inert]) [data-photo]');
const task = (page: Page) => page.getByRole('textbox', { name: 'Task title' });
const thumbnail = (page: Page, name: string) =>
  section(page).getByRole('button', { name: new RegExp(`^Open ${name}`) });
const button = (page: Page, name: string) => viewer(page).getByRole('button', { name });

/** The viewer shows this file, and has come to rest. */
async function shows(page: Page, name: string) {
  await expect(page.getByRole('dialog', { name, exact: true })).toBeVisible();
  // Its slide is in the middle of the screen.
  await expect
    .poll(() =>
      viewer(page)
        .locator('[data-slide]:not([inert])')
        .evaluate((slide) => Math.round(slide.getBoundingClientRect().left)),
    )
    .toBe(0);
}

/** Moves show a frame or more after the input that made them, so a test polls for them. */
const middleX = async (page: Page) => (await centre(photo(page))).x;
const widthOf = async (page: Page) => (await photo(page).boundingBox())!.width;

/** Photos of two shapes, with a file between them that the viewer passes over. */
async function threeFiles(page: Page, isMobile: boolean) {
  const fixture = await openTask(page);
  await attach(page, isMobile, [
    await picture(page, 'wall.png', 'teal', { width: 1600, height: 1200 }),
    { name: 'costs.txt', mimeType: 'text/plain', buffer: Buffer.from('12') },
    await picture(page, 'plan.png', 'tomato', { width: 900, height: 2000 }),
  ]);
  await expect(section(page).getByRole('heading')).toHaveText('Files · 3');
  return fixture;
}

/** The server has this many files. */
const arrived = (page: Page, headers: Record<string, string>, count: number) =>
  expect
    .poll(
      async () =>
        (await shapeRows(page.request, 'attachments', headers)).filter(
          ({ status }) => status === 'ready',
        ).length,
      { timeout: 60_000 },
    )
    .toBe(count);

/** Two seconds of moving video, recorded by the browser so that it can play it. */
async function video(page: Page, name: string): Promise<Sample> {
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 180;
    const context = canvas.getContext('2d')!;
    const recorder = new MediaRecorder(canvas.captureStream(20), { mimeType: 'video/webm' });
    const parts: Blob[] = [];
    recorder.ondataavailable = ({ data }) => parts.push(data);
    const stopped = new Promise((resolve) => {
      recorder.onstop = resolve;
    });
    recorder.start();
    for (let frame = 0; frame < 40; frame++) {
      context.fillStyle = `hsl(${frame * 9} 70% 50%)`;
      context.fillRect(0, 0, 320, 180);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    recorder.stop();
    await stopped;
    const bytes = new Uint8Array(await new Blob(parts).arrayBuffer());
    return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
  });
  return { name, mimeType: 'video/webm', buffer: Buffer.from(base64, 'base64') };
}

test('opens a photo above the task, turns the page with keys and buttons, and closes back to it', async ({
  page,
  isMobile,
}) => {
  await threeFiles(page, isMobile);
  await thumbnail(page, 'wall.png').click();
  await shows(page, 'wall.png');
  await expect(viewer(page).getByText('1 / 2')).toBeVisible();
  await expect(viewer(page).getByText('1600 × 1200')).toBeVisible({ timeout: 60_000 });
  await expect(button(page, 'Previous file')).toHaveAttribute('aria-disabled', 'true');

  await page.keyboard.press('ArrowRight');
  await shows(page, 'plan.png');
  await expect(button(page, 'Next file')).toHaveAttribute('aria-disabled', 'true');
  // The last one stays.
  await page.keyboard.press('ArrowRight');
  await shows(page, 'plan.png');
  await button(page, 'Previous file').click();
  await shows(page, 'wall.png');

  await page.keyboard.press('Escape');
  await expect(viewer(page)).toHaveCount(0);
  await expect(task(page)).toBeVisible();
  await expect(thumbnail(page, 'wall.png')).toBeFocused();

  // It closes to the file that was looked at last.
  await page.keyboard.press('Enter');
  await shows(page, 'wall.png');
  await page.keyboard.press('ArrowRight');
  await shows(page, 'plan.png');
  await button(page, 'Close').click();
  await expect(viewer(page)).toHaveCount(0);
  await expect(task(page)).toBeVisible();
  await expect(thumbnail(page, 'plan.png')).toBeFocused();
});

test('zooms a photo with the wheel, keys and buttons, and moves it about', async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, 'A phone zooms with fingers, in the next test.');
  await threeFiles(page, isMobile);
  await thumbnail(page, 'wall.png').click();
  await shows(page, 'wall.png');
  const whole = await widthOf(page);
  const middle = await centre(photo(page));
  await page.mouse.move(middle.x + 100, middle.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(() => widthOf(page)).toBeGreaterThan(whole * 1.8);
  // What is under the pointer stays there: 100 px from the middle, at 2.2 times the size.
  const expected = middle.x + 100 - 100 * Math.exp(0.8);
  expect(Math.abs((await centre(photo(page))).x - expected)).toBeLessThan(4);

  const before = await centre(photo(page));
  await page.mouse.down();
  await page.mouse.move(middle.x + 160, middle.y + 30, { steps: 5 });
  await page.waitForTimeout(150);
  await page.mouse.up();
  await expect.poll(() => middleX(page)).toBeGreaterThan(before.x + 30);
  const after = await centre(photo(page));
  // Arrow keys move a zoomed photo too, rather than turn the page.
  await page.keyboard.press('ArrowRight');
  await shows(page, 'wall.png');
  await expect.poll(() => middleX(page)).toBeLessThan(after.x - 40);

  await page.keyboard.press('0');
  await expect.poll(() => widthOf(page)).toBeCloseTo(whole, 0);
  await button(page, 'Zoom in').click();
  await expect(viewer(page).getByText('150%')).toBeVisible();
  await button(page, 'Reset zoom').click();
  await expect(viewer(page).getByText('100%')).toBeVisible();
  await page.mouse.dblclick(middle.x, middle.y);
  await expect.poll(() => widthOf(page)).toBeGreaterThan(whole * 2.4);
  // One Escape closes it, also with a tooltip open.
  await button(page, 'Zoom in').hover();
  await expect(page.getByRole('tooltip', { name: 'Zoom in' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(viewer(page)).toHaveCount(0);
});

test('swipes, pinches and pulls down with fingers, without moving the task behind it', async ({
  page,
  isMobile,
  browserName,
}) => {
  test.skip(!isMobile || browserName !== 'chromium', 'Touches are sent through CDP.');
  await threeFiles(page, isMobile);
  await thumbnail(page, 'wall.png').tap();
  await shows(page, 'wall.png');
  const { width, height } = page.viewportSize()!;
  const middle = { x: width / 2, y: height / 2 };
  const touch = await finger(page);
  const swipe = async (dx: number, dy: number, ms = 150) => {
    await touch.press(middle, 0);
    await touch.move({ x: middle.x + dx, y: middle.y + dy }, ms);
    await touch.lift();
  };

  await swipe(-160, 10);
  await shows(page, 'plan.png');
  // There is none after it.
  await swipe(-160, 10);
  await shows(page, 'plan.png');
  await swipe(160, 10);
  await shows(page, 'wall.png');

  // One tap clears the screen for the photo, and another brings the bars back.
  const bars = viewer(page).locator('[data-viewer-bars]');
  await touch.tap(middle);
  await expect(bars).toHaveAttribute('inert');
  await page.waitForTimeout(400);
  await touch.tap(middle);
  await expect(bars).not.toHaveAttribute('inert');
  await page.waitForTimeout(400);

  const whole = await widthOf(page);
  await touch.tap(middle);
  await touch.tap(middle);
  await expect.poll(() => widthOf(page)).toBeGreaterThan(whole * 2.4);
  await expect(bars).not.toHaveAttribute('inert');
  // Zoomed, a swipe moves the photo: it neither turns the page nor closes.
  await swipe(-160, 0);
  await shows(page, 'wall.png');
  await swipe(0, 200);
  await shows(page, 'wall.png');
  await touch.tap(middle);
  await touch.tap(middle);
  await expect.poll(() => widthOf(page)).toBeCloseTo(whole, 0);

  const session = await page.context().newCDPSession(page);
  const pinch = (type: string, apart: number) =>
    session.send('Input.dispatchTouchEvent', {
      type: type as 'touchStart',
      touchPoints:
        type === 'touchEnd'
          ? []
          : [
              { x: middle.x - apart, y: middle.y, id: 1 },
              { x: middle.x + apart, y: middle.y, id: 2 },
            ],
    });
  await pinch('touchStart', 40);
  for (const apart of [50, 60, 70, 80, 100, 120]) await pinch('touchMove', apart);
  await pinch('touchEnd', 0);
  await expect.poll(() => widthOf(page)).toBeCloseTo(whole * 3, -1);
  await shows(page, 'wall.png');
  await page.waitForTimeout(400);
  await touch.tap(middle);
  await touch.tap(middle);
  await expect.poll(() => widthOf(page)).toBeCloseTo(whole, 0);

  // A short pull springs back, and a longer one closes the photo, but not the task.
  await swipe(0, 60, 400);
  await expect.poll(async () => (await centre(photo(page))).y).toBeCloseTo(middle.y, 0);
  await swipe(5, 220, 300);
  await expect(viewer(page)).toHaveCount(0);
  await expect(task(page)).toBeVisible();
  await expect(thumbnail(page, 'wall.png')).toBeFocused();
});

test('plays a video that was opened, and waits with one that was paged to', async ({
  page,
  isMobile,
}) => {
  await openTask(page);
  await attach(page, isMobile, [await video(page, 'clip.webm'), await picture(page, 'wall.png')]);
  await thumbnail(page, 'clip.webm').click();
  await shows(page, 'clip.webm');
  const player = viewer(page).locator('video');
  await expect
    .poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime))
    .toBeGreaterThan(0.1);
  await page.keyboard.press('ArrowRight');
  await shows(page, 'wall.png');
  await expect(player).toHaveCount(0);
  await page.keyboard.press('ArrowLeft');
  await shows(page, 'clip.webm');
  const isPaused = () => player.evaluate((element: HTMLVideoElement) => element.paused);
  await expect(player).toBeVisible();
  expect(await isPaused()).toBe(true);
  await page.keyboard.press(' ');
  await expect.poll(isPaused).toBe(false);
});

test('goes on to the next file when someone removes the one shown, and closes after the last', async ({
  page,
  isMobile,
}) => {
  const { headers } = await threeFiles(page, isMobile);
  await arrived(page, headers, 3);
  await thumbnail(page, 'wall.png').click();
  await shows(page, 'wall.png');
  const remove = async (size: string) => {
    // The size comes with the synced row. Until that is here, the device shows its own upload.
    await expect(viewer(page).getByText(size)).toBeVisible({ timeout: 60_000 });
    const id = await viewer(page).locator('[data-slide]:not([inert])').getAttribute('data-slide');
    expect((await page.request.delete(`/api/attachments/${id}`, { headers })).ok()).toBe(true);
  };
  await remove('1600 × 1200');
  await shows(page, 'plan.png');
  await expect(page.getByText('“wall.png” was removed')).toBeVisible();
  await expect(button(page, 'Next file')).toHaveCount(0);
  await remove('900 × 2000');
  await expect(viewer(page)).toHaveCount(0);
  await expect(task(page)).toBeVisible();
});

test('shows the preview while the original cannot be read, and then the original', async ({
  page,
  isMobile,
  browser,
}) => {
  const { headers } = await threeFiles(page, isMobile);
  await arrived(page, headers, 3);
  // Another device of the same account, which has no copies of its own.
  const other = await browser.newContext({
    ...test.info().project.use,
    storageState: await page.context().storageState(),
  });
  const device = await other.newPage();
  let isDown = true;
  const originals: string[] = [];
  await device.route('**/api/attachments/*/content?*', (route) => {
    if (route.request().url().includes('preview=true')) return route.fallback();
    originals.push(route.request().url());
    return isDown ? route.abort('connectionrefused') : route.fallback();
  });
  await device.goto(page.url());
  await expect(thumbnail(device, 'wall.png').locator('img')).toBeVisible({ timeout: 60_000 });
  await thumbnail(device, 'wall.png').click();
  await shows(device, 'wall.png');
  await expect(viewer(device).getByText('Only a preview')).toBeVisible();
  // It asked once more, with a link of its own.
  expect(new Set(originals).size).toBe(2);
  const drawn = () =>
    photo(device)
      .getByRole('img', { name: 'wall.png' })
      .evaluate((image: HTMLImageElement) => image.naturalWidth);
  expect(await drawn()).toBeLessThan(1600);
  const size = await widthOf(device);
  isDown = false;
  await button(device, 'Close').click();
  await thumbnail(device, 'wall.png').click();
  await expect.poll(drawn).toBe(1600);
  await expect(viewer(device).getByText('Only a preview')).toHaveCount(0);
  expect(await widthOf(device)).toBeCloseTo(size, 0);
  await other.close();
});

test('opens a comment’s photo with the others of that comment, and saves it', async ({
  page,
  isMobile,
}) => {
  await threeFiles(page, isMobile);
  await waitForCommentsSync(page);
  await page.getByRole('button', { name: /^Write a comment/ }).click();
  const composer = page.getByRole('region', { name: 'Comment editor' });
  const attachButton = composer.getByRole('button', { name: 'Attach files' });
  const chooser = page.waitForEvent('filechooser');
  await attachButton.click();
  if (isMobile) await page.getByRole('menuitem', { name: 'Files' }).click();
  await (await chooser).setFiles([await picture(page, 'sketch.png')]);
  await composer.getByRole('button', { name: 'Send' }).click();
  const comment = page.getByRole('article', { name: 'You commented' });
  await comment.getByRole('button', { name: /^Open sketch\.png/ }).click();
  await shows(page, 'sketch.png');
  await expect(button(page, 'Next file')).toHaveCount(0);
  const download = page.waitForEvent('download');
  await button(page, 'Save to device').click();
  expect((await download).suggestedFilename()).toBe('sketch.png');
  await shows(page, 'sketch.png');
  // The browser's Back closes the task, and the viewer with it.
  await page.goBack();
  await expect(viewer(page)).toHaveCount(0);
});

test('makes room for something that another app shares', async ({ page, isMobile }) => {
  await threeFiles(page, isMobile);
  await thumbnail(page, 'wall.png').click();
  await shows(page, 'wall.png');

  // As the Android app takes a share while it is open.
  await page.evaluate(async () => {
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    const { receiveShare } = await import(/* @vite-ignore */ '/src/lib/shareClaims.ts');
    const { newShare } = await import(/* @vite-ignore */ '/src/lib/shareInbox.ts');
    const sent = { title: '', text: 'Paint the fence', url: '' };
    await receiveShare(newShare(sent, { userId: getSignedInUser().id }));
  });
  await expect(viewer(page)).toHaveCount(0);
  const capture = page.getByRole('dialog', { name: 'New task', exact: true });
  const title = capture.getByRole('textbox', { name: 'Task title' });
  await expect(title).toHaveValue('Paint the fence');
  await expect(title).toBeFocused();
  // Keys go to the window, wherever its caret starts.
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  await expect(title).toHaveValue('Paint the fence!');
});

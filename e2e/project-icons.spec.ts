import { deflateSync } from 'node:zlib';
import { expect, type Locator, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, shapeRows, signUp, switcherItem, waitForDeviceSync } from './helpers';
import { endOpenRequests } from './server-connection';

const synced = expect.configure({ timeout: 60_000 });

function crc32(bytes: Buffer) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

/** A real PNG of one color: an "app icon" larger than the 256 px the app stores. */
function png(side: number, rgb: [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(side, 0);
  header.writeUInt32BE(side, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const pixel = Buffer.from(rgb);
  const row = Buffer.concat([Buffer.from([0]), ...new Array(side).fill(pixel)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(new Array(side).fill(row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A wide logo, with a script that must never run anywhere. */
const svg = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100" viewBox="0 0 200 100">
    <script>window.parent.__svgRan = true</script>
    <rect width="200" height="100" fill="#e11d48"/>
  </svg>`,
);

const phone = (page: Page) => (page.viewportSize()?.width ?? 1024) < 768;

async function createProject(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    await (await switcherItem(page, 'New project')).click();
  } else await page.getByRole('button', { name: 'New project', exact: true }).click();
  await page.getByLabel('Project name', { exact: true }).fill('Lantern');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lantern', {
    timeout: APP_LOAD_TIMEOUT,
  });
  const parts = new URL(page.url()).pathname.split('/');
  await waitForDeviceSync(page);
  return { workspaceId: parts[2]!, projectId: parts[4]! };
}

const projectIcon = (page: Page, id: string) =>
  page.evaluate(
    async (id) => (await import('/src/lib/collections.ts')).projectsCollection.get(id)?.icon,
    id,
  );

/** An icon's drawn size, and the background and shadow of the slot it sits in. */
const iconBox = (icon: Locator) =>
  icon.evaluate((image) => {
    const { width, height } = image.getBoundingClientRect();
    const slot = getComputedStyle(image.parentElement!);
    return { width, height, slot: slot.backgroundColor, shadow: slot.boxShadow };
  });

/**
 * A square icon `side` px across. Blink's rects are float32 positions, so an icon in a surface
 * still springing into place can measure a few ULPs off (40.00006 at a top past 512 px).
 */
function expectSquare(box: { width: number; height: number }, side: number) {
  expect(box.width).toBeCloseTo(side, 1);
  expect(box.height).toBeCloseTo(side, 1);
}

/** The custom icon wherever the project shows outside settings: the rail, or the switcher. */
async function expectAround(page: Page, src: string | null) {
  const custom = 'img[data-project-icon="custom"]';
  if (phone(page)) {
    await page.getByRole('button', { name: 'Switch project or workspace', exact: true }).click();
    const item = await switcherItem(page, 'Lantern');
    if (src) {
      await expect(item.locator(custom)).toHaveAttribute('src', src);
      // It fills the tile's 40 px icon slot itself, with no squircle behind it.
      const box = await iconBox(item.locator(custom));
      expectSquare(box, 40);
      expect(box.slot).toBe('rgba(0, 0, 0, 0)');
      expect(box.shadow).not.toContain('inset');
    } else await expect(item.locator(custom)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
  } else {
    const rail = page.getByRole('link', { name: 'Lantern', exact: true });
    if (src) {
      await expect(rail.locator(custom)).toHaveAttribute('src', src);
      // Larger than the rail's 20 px line icons.
      expectSquare(await iconBox(rail.locator(custom)), 28);
    } else await expect(rail.locator(custom)).toHaveCount(0);
  }
}

test('uploads, shows, replaces and removes a custom project icon', async ({
  page,
  context,
  isMobile,
}) => {
  const account = await signUp(page);
  const ids = await createProject(page, isMobile);
  const board = `/w/${ids.workspaceId}/p/${ids.projectId}`;
  await page.goto(`${board}/settings`);
  const upload = page.getByRole('button', { name: 'Upload image', exact: true });
  await expect(upload).toBeEnabled({ timeout: APP_LOAD_TIMEOUT });
  const picker = page.locator('[data-project-icon-upload]');

  // An SVG logo is drawn into a square on the device; the server stores a bitmap.
  await page.getByLabel('Project icon image').setInputFiles({
    name: 'logo.svg',
    mimeType: 'image/svg+xml',
    buffer: svg,
  });
  await synced.poll(() => projectIcon(page, ids.projectId)).toMatch(/^custom:[0-9a-f]{32}$/);
  const first = picker.locator('img[data-project-icon="custom"]');
  await expect(first).toBeVisible();
  const firstSrc = (await first.getAttribute('src'))!;
  // It fills the picker's slot, with nothing behind it.
  const firstBox = await iconBox(first);
  expectSquare(firstBox, 40);
  expect(firstBox.slot).toBe('rgba(0, 0, 0, 0)');
  expect(firstSrc).toMatch(/^data:image\/(webp|png);base64,/);
  expect(await page.evaluate(() => (window as { __svgRan?: boolean }).__svgRan)).toBeUndefined();
  const [row] = await shapeRows(page.request, 'project-icons', account.headers);
  expect(row).toMatchObject({ project_id: ids.projectId, workspace_id: ids.workspaceId });
  expect(['image/webp', 'image/png']).toContain(row!.content_type);
  // Drawn whole into a square, rounded as an app icon.
  const size = await first.evaluate((image: HTMLImageElement) => ({
    width: image.naturalWidth,
    height: image.naturalHeight,
    radius: getComputedStyle(image).borderTopLeftRadius,
  }));
  expect(size.width).toBe(256);
  expect(size.height).toBe(256);
  expect(size.radius).not.toBe('0px');

  // Everywhere the project shows: the rail, or the phone's switcher over its board.
  await page.goto(board);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lantern', {
    timeout: APP_LOAD_TIMEOUT,
  });
  if (isMobile) {
    // A phone board's title chip is the image alone.
    const title = page.getByRole('button', { name: 'Switch project or workspace', exact: true });
    const box = await iconBox(title.locator('img[data-project-icon="custom"]'));
    expectSquare(box, 36);
    expect(box.slot).toBe('rgba(0, 0, 0, 0)');
    expect(box.shadow).not.toContain('inset');
  }
  await expectAround(page, firstSrc);

  // A new image replaces it in place.
  await page.goto(`${board}/settings`);
  await page.getByLabel('Project icon image').setInputFiles({
    name: 'app-icon.png',
    mimeType: 'image/png',
    buffer: png(512, [37, 99, 235]),
  });
  await synced.poll(() => projectIcon(page, ids.projectId)).not.toBe(row && `custom:${row.hash}`);
  const replaced = picker.locator('img[data-project-icon="custom"]');
  await synced.poll(() => replaced.getAttribute('src')).not.toBe(firstSrc);
  const secondSrc = (await replaced.getAttribute('src'))!;
  await expectAround(page, secondSrc);
  await synced
    .poll(async () => (await shapeRows(page.request, 'project-icons', account.headers)).length)
    .toBe(1);

  // Offline it still shows, uploading waits for a connection, and removing queues.
  await context.setOffline(true);
  await endOpenRequests(page);
  await expect(page.getByRole('button', { name: 'Replace image', exact: true })).toBeDisabled();
  await expect(page.getByText('Uploading an image needs a connection.')).toBeVisible();
  await expectAround(page, secondSrc);
  await page.getByRole('button', { name: 'Remove image', exact: true }).click();
  await expect(picker.locator('img[data-project-icon="custom"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Default icon', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await context.setOffline(false);
  await synced
    .poll(async () => (await shapeRows(page.request, 'project-icons', account.headers)).length)
    .toBe(0);
  await expectAround(page, null);

  // Picking a bundled icon after an upload removes the image too.
  await page.getByLabel('Project icon image').setInputFiles({
    name: 'app-icon.png',
    mimeType: 'image/png',
    buffer: png(300, [22, 163, 74]),
  });
  await synced.poll(() => projectIcon(page, ids.projectId)).toMatch(/^custom:/);
  await page.getByRole('button', { name: 'Home icon', exact: true }).click();
  await synced
    .poll(async () => (await shapeRows(page.request, 'project-icons', account.headers)).length)
    .toBe(0);
  expect(await projectIcon(page, ids.projectId)).toBe('house');
});

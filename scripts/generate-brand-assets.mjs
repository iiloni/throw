import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceRoot = resolve(root, 'throw-brand');
const check = process.argv.includes('--check');
assert(
  process.argv.slice(2).every((arg) => arg === '--check'),
  'Usage: node scripts/generate-brand-assets.mjs [--check]',
);

// Verify reviewed brand sources and their exported SVGs before copying them, without
// requiring Python in the development or build containers.
const manifest = JSON.parse(await readFile(resolve(sourceRoot, 'package-manifest.json'), 'utf8'));
for (const [path, entry] of Object.entries(manifest.files)) {
  const bytes = await readFile(resolve(sourceRoot, path));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    entry.sha256,
    `Brand source changed: ${path}; review and regenerate its integrity manifest first.`,
  );
}

let count = 0;
async function output(path, bytes) {
  const destination = resolve(root, path);
  const expected = Buffer.from(bytes);
  if (check) {
    assert.deepEqual(await readFile(destination), expected, `Generated asset differs: ${path}`);
  } else {
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, expected);
  }
  count++;
}

async function copy(source, destination) {
  await output(destination, await readFile(resolve(sourceRoot, source)));
}

async function render(source, size) {
  // librsvg preserves the supplied sRGB gradients, filters and luminance masks.
  // Render directly at the target resolution; density never selects a detail tier.
  return sharp(await readFile(resolve(sourceRoot, source)))
    .resize(size, size)
    .ensureAlpha()
    .png()
    .toBuffer();
}

// PNG-backed ICO frames preserve alpha, including the rounded tile's corners.
function ico(frames) {
  const header = Buffer.alloc(6 + frames.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(frames.length, 4);
  let offset = header.length;
  for (const [index, { size, bytes }] of frames.entries()) {
    const entry = 6 + index * 16;
    header[entry] = size;
    header[entry + 1] = size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(bytes.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += bytes.length;
  }
  return Buffer.concat([header, ...frames.map(({ bytes }) => bytes)]);
}

const densities = [
  ['mdpi', 1],
  ['hdpi', 1.5],
  ['xhdpi', 2],
  ['xxhdpi', 3],
  ['xxxhdpi', 4],
];
const nativeRoot = 'apps/web/android/app/src';
for (const channel of ['stable', 'preview', 'dev']) {
  const publicRoot = `apps/web/public${channel === 'stable' ? '' : `/${channel}`}`;
  const native = `${nativeRoot}/${channel === 'stable' ? 'main' : channel}/res`;
  const suffix = channel === 'stable' ? '' : `_${channel}`;
  const primary = `${channel}/throw-icon-${channel}.svg`;
  const small = `${channel}/throw-icon-${channel}-small.svg`;
  const micro = `${channel}/throw-favicon-${channel}.svg`;
  const maskable = `${channel}/throw-maskable-${channel}.svg`;
  await copy(primary, `${publicRoot}/icon.svg`);
  await copy(small, `${publicRoot}/icon-small.svg`);
  await copy(micro, `${publicRoot}/favicon-mark.svg`);
  const favicon = ico(
    await Promise.all(
      [16, 32, 48].map(async (size) => ({
        size,
        bytes: await render(size < 48 ? micro : small, size),
      })),
    ),
  );
  await output(`${publicRoot}/favicon.ico`, favicon);
  // Tools that list repositories look for an icon at the root; it identifies the product.
  if (channel === 'stable') await output('favicon.ico', favicon);
  for (const size of [16, 24, 32, 48]) {
    await output(
      `${publicRoot}/favicon-${size}x${size}.png`,
      await render(size < 48 ? micro : small, size),
    );
  }
  for (const size of [192, 512]) {
    await output(`${publicRoot}/pwa-${size}x${size}.png`, await render(primary, size));
  }
  // Apple supplies its own mask; use full bleed rather than another rounded square.
  await output(`${publicRoot}/apple-touch-icon.png`, await render(maskable, 180));
  await output(`${publicRoot}/maskable-512x512.png`, await render(maskable, 512));

  for (const orientation of ['horizontal', 'stacked']) {
    for (const ink of ['dark', 'light']) {
      for (const suffix of ['', '-small', '-micro']) {
        const name = `throw-lockup-${orientation}-${channel}-${ink}${suffix}.svg`;
        await copy(`wordmarks/${channel}/${name}`, `apps/web/public/wordmarks/${name}`);
      }
    }
  }

  for (const [density, scale] of densities) {
    // AndroidX uses this 288 dp icon on Android 11 and earlier. Newer Android versions
    // supply the launched alias's adaptive icon themselves.
    await output(
      `${nativeRoot}/main/res/drawable-${density}/splash${suffix}.png`,
      await render(primary, 288 * scale),
    );
    // Every flavor ships every channel's launcher artwork under its own name, so the app
    // icon switcher can select any of them (see docs/branding.md).
    const mipmap = `${nativeRoot}/main/res/mipmap-${density}`;
    // The legacy launcher displays a 48 dp icon at every density: always small-tier.
    await output(`${mipmap}/ic_launcher${suffix}.png`, await render(small, 48 * scale));
    // The sources already contain their safe-zone transform. Map the entire canvas to
    // 108 dp; AdaptiveIconDrawable applies its own mask and viewport.
    for (const layer of ['foreground', 'background']) {
      await output(
        `${mipmap}/ic_launcher_${layer}${suffix}.png`,
        await render(`${channel}/throw-adaptive-${layer}-${channel}.svg`, 108 * scale),
      );
    }
    if (channel === 'stable') {
      await output(
        `${mipmap}/ic_launcher_monochrome.png`,
        await render('shared/throw-adaptive-monochrome.svg', 108 * scale),
      );
    } else {
      // A flavor overlay named ic_launcher* would replace the stable choice in that flavor.
      const overlay = resolve(root, `${native}/mipmap-${density}`);
      const exists = await access(overlay).then(
        () => true,
        () => false,
      );
      if (check) assert(!exists, `Stale launcher overlay: ${native}/mipmap-${density}`);
      else await rm(overlay, { recursive: true, force: true });
    }
  }
}

// The notification small icon. Android scales the whole drawable into the status bar's 24 dp
// box and paints its alpha alone, so the adaptive monochrome layer's safe-zone margin would draw
// the mark at about 11 dp. Crop its canvas to the mark, centered, with the longer side at 20 dp.
const monochrome = await readFile(
  resolve(sourceRoot, 'shared/throw-adaptive-monochrome.svg'),
  'utf8',
);
const monochromeCanvas = 'width="1024" height="1024" viewBox="0 0 1024 1024"';
assert(
  monochrome.includes(monochromeCanvas),
  'The monochrome layer’s canvas changed; review the status bar icon.',
);
const monochromePixels = await sharp(Buffer.from(monochrome)).ensureAlpha().raw().toBuffer();
let [left, top, right, bottom] = [1024, 1024, 0, 0];
for (let y = 0; y < 1024; y++) {
  for (let x = 0; x < 1024; x++) {
    if (monochromePixels[(y * 1024 + x) * 4 + 3] === 0) continue;
    [left, top] = [Math.min(left, x), Math.min(top, y)];
    [right, bottom] = [Math.max(right, x + 1), Math.max(bottom, y + 1)];
  }
}
const statusSide = (Math.max(right - left, bottom - top) * 24) / 20;
const statusX = (left + right - statusSide) / 2;
const statusY = (top + bottom - statusSide) / 2;
for (const [density, scale] of densities) {
  const size = 24 * scale;
  const cropped = monochrome.replace(
    monochromeCanvas,
    `width="${size}" height="${size}" viewBox="${statusX} ${statusY} ${statusSide} ${statusSide}"`,
  );
  await output(
    `${nativeRoot}/main/res/drawable-${density}/ic_stat_throw.png`,
    await sharp(Buffer.from(cropped)).ensureAlpha().png().toBuffer(),
  );
}

for (const ink of ['dark', 'light']) {
  await copy(
    `wordmarks/throw-wordmark-${ink}.svg`,
    `apps/web/public/wordmarks/throw-wordmark-${ink}.svg`,
  );
  await copy(`shared/throw-mark-mono-${ink}.svg`, `apps/web/public/throw-mark-mono-${ink}.svg`);
}
// Each channel's adaptive icon pairs its own background with its own foreground: the
// ribbons and project accent change color with the channel too.
for (const channel of ['stable', 'preview', 'dev']) {
  const suffix = channel === 'stable' ? '' : `_${channel}`;
  for (const version of [26, 33]) {
    await output(
      `${nativeRoot}/main/res/mipmap-anydpi-v${version}/ic_launcher${suffix}.xml`,
      `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@mipmap/ic_launcher_background${suffix}" />
    <foreground android:drawable="@mipmap/ic_launcher_foreground${suffix}" />${version === 33 ? '\n    <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />' : ''}
</adaptive-icon>
`,
    );
  }
}
console.log(
  `${check ? 'Verified' : 'Generated'} ${count} platform assets with sharp ${sharp.versions.sharp}, librsvg ${sharp.versions.rsvg}.`,
);

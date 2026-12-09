import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';

// The pure resizing steps need no database.
vi.mock('../db/client', () => ({ db: {}, sql: {} }));

const { icoPngs, makeIcon, makeThumbnail } = await import('./images');

const solid = (width: number, height: number, color: { r: number; g: number; b: number }) =>
  sharp({ create: { width, height, channels: 4, background: { ...color, alpha: 1 } } })
    .png()
    .toBuffer();

describe('makeThumbnail', () => {
  it('fits large images in 720 px as WebP', async () => {
    const thumbnail = await makeThumbnail(await solid(1600, 900, { r: 10, g: 120, b: 200 }));
    expect(thumbnail).toMatchObject({ width: 720, height: 405 });
    expect((await sharp(thumbnail!.data).metadata()).format).toBe('webp');
  });

  it('keeps small images their size and drops tracking pixels', async () => {
    expect(await makeThumbnail(await solid(200, 100, { r: 0, g: 0, b: 0 }))).toMatchObject({
      width: 200,
      height: 100,
    });
    expect(await makeThumbnail(await solid(1, 1, { r: 0, g: 0, b: 0 }))).toBeNull();
  });

  it('refuses what is not an image', async () => {
    await expect(makeThumbnail(Buffer.from('<html></html>'))).rejects.toThrow();
  });
});

describe('makeIcon', () => {
  it('stores a 64 px PNG and finds its hue', async () => {
    const icon = await makeIcon(await solid(32, 32, { r: 0, g: 0, b: 255 }));
    const meta = await sharp(icon!.png).metadata();
    expect(meta).toMatchObject({ format: 'png', width: 64, height: 64 });
    expect(icon!.hue).toBeGreaterThan(255);
    expect(icon!.hue).toBeLessThan(270);
  });

  it('gives gray icons no hue and junk no icon', async () => {
    expect((await makeIcon(await solid(16, 16, { r: 40, g: 40, b: 40 })))?.hue).toBeNull();
    expect(await makeIcon(Buffer.from('not an icon'))).toBeNull();
  });

  it('reads PNGs inside an ICO', async () => {
    const png = await solid(32, 32, { r: 255, g: 0, b: 0 });
    const header = Buffer.alloc(6 + 16);
    header.writeUInt16LE(0, 0);
    header.writeUInt16LE(1, 2);
    header.writeUInt16LE(1, 4);
    header.writeUInt8(32, 6);
    header.writeUInt32LE(png.length, 6 + 8);
    header.writeUInt32LE(header.length, 6 + 12);
    const ico = Buffer.concat([header, png]);
    expect(icoPngs(ico)).toHaveLength(1);
    expect((await makeIcon(ico))?.hue).toBe(29);
  });
});

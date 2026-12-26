import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectMedia, lane, readProbe, spacedTimes, viewMedia } from './media';

let dir: string;
let source: string;
let preview: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'throw-media-'));
  source = join(dir, 'source');
  preview = join(dir, 'preview.tmp');
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const nothing = {
  width: null,
  height: null,
  durationMs: null,
  frameRate: null,
  hasPreview: false,
};

describe('images', () => {
  it('get their displayed size and a small preview without their metadata', async () => {
    // Taken with the phone on its side: stored 1600 wide, shown 1200 wide.
    await sharp({ create: { width: 1600, height: 1200, channels: 3, background: 'teal' } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toFile(source);
    expect(await inspectMedia(source, 'image', preview)).toEqual({
      ...nothing,
      width: 1200,
      height: 1600,
      hasPreview: true,
    });
    const made = await sharp(preview).metadata();
    expect(made).toMatchObject({ format: 'webp', width: 540, height: 720 });
    expect(made.orientation).toBeUndefined();
  });

  it('are kept without a preview when they are not what they say', async () => {
    for (const content of [
      '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><rect width="9" height="9"/></svg>',
      '<!doctype html><script>alert(1)</script>',
      'not an image',
    ]) {
      await writeFile(source, content);
      expect(await inspectMedia(source, 'image', preview)).toEqual(nothing);
      expect(await readdir(dir)).toEqual(['source']);
    }
  });

  it('are not decoded past the pixel limit', async () => {
    // A flat PNG of 81 megapixels is a few hundred kilobytes.
    await sharp({ create: { width: 9000, height: 9000, channels: 3, background: 'teal' } })
      .png()
      .toFile(source);
    expect(await inspectMedia(source, 'image', preview)).toEqual(nothing);
    expect(await readdir(dir)).toEqual(['source']);
  });
});

it('does not look into other files', async () => {
  await writeFile(source, 'anything');
  expect(await inspectMedia(source, 'file', preview)).toEqual(nothing);
});

describe('readProbe', () => {
  const video = (stream: object, format: object = { duration: '12.345000' }) =>
    readProbe(JSON.stringify({ streams: [stream], format }), 'video');

  it('reads a video’s displayed size, length and frame rate', () => {
    expect(video({ width: 1920, height: 1080, avg_frame_rate: '30000/1001' })).toEqual({
      ...nothing,
      width: 1920,
      height: 1080,
      durationMs: 12_345,
      frameRate: 29.97,
    });
    expect(video({ width: 1920, height: 1080, side_data_list: [{ rotation: -90 }] })).toMatchObject(
      { width: 1080, height: 1920, frameRate: null },
    );
  });

  it('takes what makes no sense for unknown', () => {
    expect(video({ avg_frame_rate: '0/0' }, { duration: 'N/A' })).toEqual(nothing);
    expect(video({ avg_frame_rate: '90000/1' }, { duration: '1e12' })).toEqual(nothing);
    expect(readProbe('{}', 'video')).toEqual(nothing);
  });

  it('does not give a recording the size of its cover', () => {
    const json = JSON.stringify({
      streams: [{ width: 500, height: 500, avg_frame_rate: '0/0' }],
      format: { duration: '3.5' },
    });
    expect(readProbe(json, 'audio')).toEqual({ ...nothing, durationMs: 3500 });
  });
});

describe('what an agent is shown', () => {
  const image = { kind: 'image', durationMs: null } as const;

  it('is an image turned upright, scaled down and on white', async () => {
    await sharp({
      create: {
        width: 4000,
        height: 2000,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .withMetadata({ orientation: 6 })
      .webp({ lossless: true })
      .toFile(source);
    const pictures = await viewMedia(source, image, preview);
    if (pictures === 'busy') throw new Error('busy');
    expect(pictures).toMatchObject([{ width: 784, height: 1568, atMs: null }]);
    const { data, info } = await sharp(pictures[0]!.data)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(info.channels).toBe(3);
    expect(data.subarray(0, 3)).toEqual(Buffer.from([255, 255, 255]));
  });

  it('keeps a small image’s size', async () => {
    await sharp({ create: { width: 40, height: 30, channels: 3, background: 'teal' } })
      .png()
      .toFile(source);
    expect(await viewMedia(source, image, preview)).toMatchObject([{ width: 40, height: 30 }]);
  });

  it('is nothing for what sharp may not decode or is too large to', async () => {
    await writeFile(source, '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
    expect(await viewMedia(source, image, preview)).toEqual([]);
    await sharp({ create: { width: 9000, height: 9000, channels: 3, background: 'teal' } })
      .png()
      .toFile(source);
    expect(await viewMedia(source, image, preview)).toEqual([]);
  });

  it('spaces frames evenly, away from the ends', () => {
    expect(spacedTimes(60_000)).toEqual([5000, 15_000, 25_000, 35_000, 45_000, 55_000]);
  });
});

describe('lane', () => {
  it('runs a few at a time, in order, and lets a waiting one give up', async () => {
    const inTurn = lane(1);
    const order: string[] = [];
    let finish = () => {};
    const first = inTurn(() => new Promise<void>((resolve) => (finish = resolve)));
    const abort = new AbortController();
    const second = inTurn(async () => order.push('second'), abort.signal);
    const third = inTurn(async () => order.push('third'));
    abort.abort(new Error('gave up'));
    await expect(second).rejects.toThrow('gave up');
    expect(order).toEqual([]);
    finish();
    await Promise.all([first, third]);
    expect(order).toEqual(['third']);
    await inTurn(async () => order.push('fourth'));
    expect(order).toEqual(['third', 'fourth']);
  });
});

import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectMedia, readProbe } from './media';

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

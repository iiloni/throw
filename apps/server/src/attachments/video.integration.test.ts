import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectMedia, viewMedia } from './media';

// The server's image has FFmpeg (see the Dockerfile), which `check` and CI run in.
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const fixture = new URL('../../../../e2e/fixtures/video.mp4', import.meta.url);
const nothing = {
  width: null,
  height: null,
  durationMs: null,
  frameRate: null,
  hasPreview: false,
};

describe.skipIf(!ffmpeg)('videos', () => {
  let dir: string;
  let source: string;
  let preview: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'throw-video-'));
    source = join(dir, 'source');
    preview = join(dir, 'preview.tmp');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('get a poster, their size, length and frame rate, and stay as they were', async () => {
    await copyFile(fixture, source);
    expect(await inspectMedia(source, 'video', preview)).toEqual({
      width: 320,
      height: 180,
      durationMs: 1000,
      frameRate: 12,
      hasPreview: true,
    });
    expect(await sharp(preview).metadata()).toMatchObject({
      format: 'webp',
      width: 320,
      height: 180,
    });
    expect(await readFile(source)).toEqual(await readFile(fixture));
  }, 30_000);

  it('are kept without a poster when they cannot be read', async () => {
    const video = await readFile(fixture);
    // Cut off before its first frame: a file that says what it is and holds nothing.
    for (const content of ['not a video', video.subarray(0, 900)]) {
      await writeFile(source, content);
      expect((await inspectMedia(source, 'video', preview)).hasPreview).toBe(false);
      expect(await readdir(dir)).toEqual(['source']);
    }
  }, 30_000);

  it('cannot name other files or addresses', async () => {
    const other = join(dir, 'other.mp4');
    await copyFile(fixture, other);
    for (const playlist of [
      `ffconcat version 1.0\nfile '${other}'\n`,
      `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nfile://${other}\n#EXT-X-ENDLIST\n`,
      `#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttp://127.0.0.1:9/x.ts\n#EXT-X-ENDLIST\n`,
      `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></MPD>`,
    ]) {
      await writeFile(source, playlist);
      expect(await inspectMedia(source, 'video', preview)).toEqual(nothing);
    }
  }, 60_000);

  it('are not the only thing with a length: a plain WAV has one too', async () => {
    const [rate, seconds] = [8000, 2];
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + rate * seconds, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate, 28);
    header.writeUInt16LE(1, 32);
    header.writeUInt16LE(8, 34);
    header.write('data', 36);
    header.writeUInt32LE(rate * seconds, 40);
    await writeFile(source, Buffer.concat([header, Buffer.alloc(rate * seconds, 128)]));
    expect(await inspectMedia(source, 'audio', preview)).toEqual({ ...nothing, durationMs: 2000 });
  }, 30_000);

  it('are given back as recordings without a picture', async () => {
    await copyFile(fixture, source);
    expect(await inspectMedia(source, 'audio', preview)).toEqual({ ...nothing, durationMs: 1000 });
  }, 30_000);

  it('show an agent frames, also when they do not say how long they are', async () => {
    await copyFile(fixture, source);
    const known = await viewMedia(source, { kind: 'video', durationMs: 1000 }, preview);
    if (known === 'busy') throw new Error('busy');
    expect(known.map(({ atMs }) => atMs)).toEqual([83, 250, 417, 583, 750, 917]);
    expect(known[0]).toMatchObject({ width: 320, height: 180 });
    expect(known[0]!.data.equals(known[5]!.data)).toBe(false);
    const unknown = await viewMedia(source, { kind: 'video', durationMs: null }, preview);
    expect(unknown).toHaveLength(6);
    expect(unknown).toMatchObject([{ atMs: 83 }, {}, {}, {}, {}, { atMs: 917 }]);
    expect(await readdir(dir)).toEqual(['source']);

    // Between two frames the earlier one is still on the screen, as is the last until the end.
    const same = await viewMedia(
      source,
      { kind: 'video', durationMs: 1000 },
      preview,
      [500, 580, 584, 920, 1000],
    );
    if (same === 'busy') throw new Error('busy');
    const [first, still, next, last, end] = same.map(({ data }) => data.toString('base64'));
    expect(still).toBe(first);
    expect(next).not.toBe(first);
    expect(end).toBe(last);
  }, 30_000);

  it('show nothing of a file that names others, or past the end', async () => {
    const video = { kind: 'video', durationMs: 1000 } as const;
    await copyFile(fixture, source);
    expect(await viewMedia(source, video, preview, [5000])).toEqual([]);
    const other = join(dir, 'other.mp4');
    await copyFile(fixture, other);
    await writeFile(source, `ffconcat version 1.0\nfile '${other}'\n`);
    expect(await viewMedia(source, video, preview, [0])).toEqual([]);
    expect(await viewMedia(source, { ...video, durationMs: null }, preview)).toEqual([]);
  }, 30_000);

  it('show the frame on the screen at each moment, whatever the container', async () => {
    // Both are a grey that gets lighter every second (see their README).
    const secondsSeen = async (name: string, durationMs: number | null, at: number[]) => {
      await copyFile(new URL(`../../../../e2e/fixtures/${name}`, import.meta.url), source);
      const pictures = await viewMedia(source, { kind: 'video', durationMs }, preview, at);
      if (pictures === 'busy') throw new Error('busy');
      return Promise.all(
        pictures.map(async ({ data, sinceMs }) => {
          const { channels } = await sharp(data).stats();
          return [Math.round((channels[0]!.mean - 5) / 35), Math.round(sinceMs!)];
        }),
      );
    };
    // MPEG-TS has no index of its keyframes, which are three seconds apart here.
    expect(await secondsSeen('gop.m2ts', 6000, [0, 1050, 2950, 3000, 4050, 5990])).toEqual([
      [0, 0],
      [1, 1000],
      [2, 2900],
      [3, 3000],
      [4, 4000],
      [5, 5900],
    ]);
    // Nothing moves from 2 to 4 seconds nor from 5 on, and it does not say how long it is.
    expect(await secondsSeen('still.webm', null, [500, 3500, 4000, 9000])).toEqual([
      [0, 500],
      [1, 1900],
      [4, 4000],
      [4, 4900],
    ]);
  }, 30_000);
});

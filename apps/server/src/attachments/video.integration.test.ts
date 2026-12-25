import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectMedia } from './media';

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
});

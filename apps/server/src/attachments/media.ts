import { execFile } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { type Attachment, type AttachmentKind, MAX_ATTACHMENT_FRAMES } from '@throw/shared';
import sharp from 'sharp';
import { z } from 'zod';

/**
 * Reads what uploaded media is and makes its preview. The files are whatever someone sent, so
 * every step is bounded in size, time and memory, and a file that fails any of them is kept as
 * it is, without a preview (ADR 0025).
 */
export type MediaInfo = Pick<
  Attachment,
  'width' | 'height' | 'durationMs' | 'frameRate' | 'hasPreview'
>;

/** Previews fit this box, as link previews do: a full-width card on a phone at 2x. */
const PREVIEW_SIZE = 720;
/** Room for the 48 and 50 megapixel photos phones take. Decoding one needs four bytes each. */
const MAX_PIXELS = 64_000_000;
const TIMEOUT_MS = 10_000;
/** FFmpeg's address space, in KiB. A 4K video needs a third of it. */
const FFMPEG_MEMORY_KB = 1536 * 1024;
/** Files processed at a time. The others wait, so a batch of uploads cannot fill the memory. */
const CONCURRENCY = 2;

/** What sharp may decode. An SVG named `image/png` would otherwise be drawn. */
const IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'heif']);
/**
 * Containers only, read from the local disk: a playlist or a concat script could name other
 * files and addresses. The Dockerfile builds FFmpeg with nothing else either.
 */
const INPUT = [
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  'mov,matroska,webm,avi,mpeg,mpegts,flv,ogg,mp3,wav,flac,aac,amr',
  '-max_pixels',
  String(MAX_PIXELS),
];

/**
 * What an agent is shown of a file, small enough for MCP clients. Some refuse an answer over 1 MB,
 * and base64 adds a third, so everything shown at once stays within 512 KiB.
 */
const IMAGE_VIEW = { edge: 1568, bytes: 512 * 1024 };
const FRAME_VIEW = { edge: 1024, bytes: 80 * 1024 };
/** How long a view may wait for its turn, and then take in all: a client gives up after 60 seconds. */
const VIEW_WAIT_MS = 10_000;
const VIEW_MS = 20_000;

const NOTHING: MediaInfo = {
  width: null,
  height: null,
  durationMs: null,
  frameRate: null,
  hasPreview: false,
};

/** Runs up to `size` pieces of work at a time. The others wait in order, or until `signal` aborts. */
export function lane(size: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async function inTurn<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (active >= size)
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal?.removeEventListener('abort', giveUp);
          resolve();
        };
        const giveUp = () => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal?.reason);
        };
        waiting.push(start);
        signal?.addEventListener('abort', giveUp, { once: true });
      });
    else active += 1;
    try {
      return await work();
    } finally {
      // A waiting file takes over this one's place.
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

const inTurn = lane(CONCURRENCY);
/** Views take one of the places above at most, so agents looking at videos never hold up uploads. */
const viewInTurn = lane(1);

const execute = promisify(execFile);

/** Runs FFmpeg or ffprobe within the limits, without the server's environment and its secrets. */
async function run(
  tool: 'ffmpeg' | 'ffprobe',
  args: string[],
  { signal, maxBuffer = 1024 * 1024 }: { signal?: AbortSignal; maxBuffer?: number } = {},
) {
  const { stdout } = await execute(
    'sh',
    ['-c', 'ulimit -v "$0"; exec "$@"', String(FFMPEG_MEMORY_KB), tool, ...args],
    {
      env: { PATH: process.env.PATH },
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      signal,
      maxBuffer,
    },
  );
  return stdout;
}

/** An image to work on, with its displayed size, or null when it is not one sharp may decode. */
async function openImage(source: string | Buffer) {
  const image = sharp(source, { limitInputPixels: MAX_PIXELS, sequentialRead: true }).timeout({
    seconds: TIMEOUT_MS / 1000,
  });
  const { format, autoOrient } = await image.metadata();
  return format && IMAGE_FORMATS.has(format) ? { image, autoOrient } : null;
}

async function inspectImage(source: string, preview: string): Promise<MediaInfo> {
  const opened = await openImage(source);
  if (!opened) return NOTHING;
  const { image, autoOrient } = opened;
  const hasPreview = await image
    .rotate()
    .resize(PREVIEW_SIZE, PREVIEW_SIZE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 })
    .toFile(preview)
    .then(
      () => true,
      () => false,
    );
  return { ...NOTHING, width: autoOrient.width, height: autoOrient.height, hasPreview };
}

const probeSchema = z.object({
  streams: z
    .array(
      z.object({
        width: z.number().int().positive().optional(),
        height: z.number().int().positive().optional(),
        avg_frame_rate: z.string().optional(),
        side_data_list: z.array(z.object({ rotation: z.number().optional() })).optional(),
      }),
    )
    .default([]),
  format: z.object({ duration: z.string().optional() }).default({}),
});

/** What ffprobe said about a video or a recording. Anything implausible counts as unknown. */
export function readProbe(json: string, kind: 'video' | 'audio'): MediaInfo {
  const { streams, format } = probeSchema.parse(JSON.parse(json));
  const durationMs = Math.round(Number(format.duration) * 1000);
  const duration =
    Number.isSafeInteger(durationMs) && durationMs > 0 && durationMs < 2 ** 31 ? durationMs : null;
  const [stream] = streams;
  // An audio file's picture is its cover.
  if (!stream || kind === 'audio') return { ...NOTHING, durationMs: duration };
  const [frames = Number.NaN, per = 1] = (stream.avg_frame_rate ?? '').split('/').map(Number);
  const rate = frames / per;
  const turn = stream.side_data_list?.find((side) => side.rotation !== undefined)?.rotation ?? 0;
  const sideways = Math.abs(turn) % 180 === 90;
  return {
    ...NOTHING,
    width: (sideways ? stream.height : stream.width) ?? null,
    height: (sideways ? stream.width : stream.height) ?? null,
    durationMs: duration,
    frameRate: rate > 0 && rate <= 1000 ? Math.round(rate * 1000) / 1000 : null,
  };
}

/**
 * Writes one frame of a video as a WebP: its first, or the one `skipMs` after `fromMs`. Decoding
 * starts at the keyframe before `fromMs`, and what comes before the frame is dropped.
 */
function grabFrame(
  source: string,
  target: string,
  {
    edge,
    quality,
    fromMs,
    skipMs,
  }: { edge: number; quality: number; fromMs?: number; skipMs?: number },
  signal?: AbortSignal,
) {
  return run(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-threads',
      '1',
      ...INPUT,
      ...(fromMs ? ['-ss', (fromMs / 1000).toFixed(6)] : []),
      '-i',
      source,
      ...(skipMs ? ['-ss', (skipMs / 1000).toFixed(6)] : []),
      '-map',
      '0:v:0',
      '-frames:v',
      '1',
      '-vf',
      `scale=w='min(${edge},iw)':h='min(${edge},ih)':force_original_aspect_ratio=decrease`,
      '-c:v',
      'libwebp',
      '-quality',
      String(quality),
      '-threads',
      '1',
      '-f',
      'image2',
      '-update',
      '1',
      target,
    ],
    { signal },
  );
}

async function inspectRecording(
  source: string,
  kind: 'video' | 'audio',
  preview: string,
): Promise<MediaInfo> {
  const info = readProbe(
    await run('ffprobe', [
      '-loglevel',
      'error',
      ...INPUT,
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height,avg_frame_rate:stream_side_data=rotation:format=duration',
      '-of',
      'json',
      source,
    ]),
    kind,
  );
  if (kind === 'audio') return info;
  const hasPreview = await grabFrame(source, preview, { edge: PREVIEW_SIZE, quality: 80 }).then(
    () => true,
    () => false,
  );
  return { ...info, hasPreview };
}

/** Never throws: a file that cannot be read has no dimensions and no preview. */
export async function inspectMedia(
  source: string,
  kind: AttachmentKind,
  preview: string,
): Promise<MediaInfo> {
  if (kind === 'file') return NOTHING;
  return inTurn(async () => {
    const info = await (kind === 'image'
      ? inspectImage(source, preview)
      : inspectRecording(source, kind, preview)
    ).catch(() => NOTHING);
    if (!info.hasPreview) await rm(preview, { force: true });
    return info;
  });
}

/** A picture for an agent: a WebP, and the moment of the video it shows, or null for an image. */
export type Picture = {
  data: Buffer;
  width: number;
  height: number;
  atMs: number | null;
  /** When it came on the screen, which can be well before `atMs` while nothing moved. */
  sinceMs: number | null;
};

/** The image as a WebP within a box and a number of bytes, giving up quality before size. */
async function fitImage(source: string | Buffer, { edge, bytes }: { edge: number; bytes: number }) {
  const opened = await openImage(source);
  if (!opened) return null;
  const { data, info } = await opened.image
    .rotate()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    // Models see transparency as black, which hides dark text.
    .flatten({ background: 'white' })
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;
  for (const [scale, quality] of [
    [1, 85],
    [1, 60],
    [0.75, 60],
    [0.5, 50],
    [0.25, 50],
  ] as const) {
    const fitted = await sharp(data, { raw: { width, height, channels } })
      .resize(Math.max(1, Math.round(width * scale)))
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    if (fitted.data.length <= bytes)
      return { data: fitted.data, width: fitted.info.width, height: fitted.info.height };
  }
  return null;
}

type Frame = { ms: number; key: boolean };

/**
 * When each of a video's frames appears, from its start and in order, and when the last one ends.
 * Read without decoding any, so it is quick, and it gives a length to videos that lack one, as
 * browsers record. `indexed` is false for the containers FFmpeg cannot find keyframes in.
 */
async function readFrames(source: string, signal: AbortSignal) {
  const lines = await run(
    'ffprobe',
    [
      '-loglevel',
      'error',
      ...INPUT,
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=pts_time,dts_time,duration_time,flags:format=format_name,start_time',
      '-of',
      'csv',
      source,
    ],
    // Some 50 bytes a frame: three hours at 60 a second. One is read at a time.
    { signal, maxBuffer: 32 * 1024 * 1024 },
  );
  const frames: (Frame & { endMs: number })[] = [];
  // Some containers do not count from zero, but seeking does.
  let start = 0;
  let indexed = true;
  for (const line of lines.split('\n')) {
    const fields = line.split(',');
    if (fields[0] === 'format') {
      start = Number.parseFloat(fields.at(-1)!) * 1000 || 0;
      indexed = !/^mpeg(ts)?$/.test(fields[1] ?? '');
    } else if (fields[0] === 'packet') {
      const [, shown = '', decoded = '', duration = '', flags = ''] = fields;
      // AVI has only the second.
      const ms = Number.parseFloat(shown === 'N/A' ? decoded : shown) * 1000;
      if (Number.isNaN(ms)) continue;
      const endMs = ms + (Number.parseFloat(duration) * 1000 || 0);
      frames.push({ ms, endMs, key: flags.startsWith('K') });
    }
  }
  const shown = frames
    .map(({ ms, endMs, key }) => ({ ms: ms - start, endMs: endMs - start, key }))
    .filter(({ ms }) => ms >= 0)
    .sort((one, other) => one.ms - other.ms);
  return { frames: shown, endMs: shown.at(-1)?.endMs ?? null, indexed };
}

/** Where to start decoding for the frame on the screen at `atMs`, and what to drop before it. */
function seekFor(frames: readonly Frame[], indexed: boolean, atMs: number) {
  // Seeking by itself finds the next frame, but a recording of a still screen can go seconds
  // without one.
  const index = Math.max(
    0,
    frames.findLastIndex(({ ms }) => ms <= atMs),
  );
  const frame = frames[index]?.ms ?? atMs;
  const key = frames.slice(0, index + 1).findLast((one) => one.key)?.ms ?? frame;
  // A millisecond early, as the times are rounded. Without an index a seek lands anywhere nearby,
  // and landing past the keyframe would lose every frame up to the next one.
  const fromMs = Math.max(0, key - (indexed ? 1 : 1000));
  return { sinceMs: frame, fromMs, skipMs: Math.max(0, frame - fromMs - 1) };
}

/** Evenly spaced moments, away from the very start and end, which are often blank. */
export const spacedTimes = (durationMs: number, count = MAX_ATTACHMENT_FRAMES) =>
  Array.from({ length: count }, (_, index) => Math.round((durationMs * (index + 0.5)) / count));

async function viewFrames(
  source: string,
  durationMs: number | null,
  scratch: string,
  at: readonly number[] | undefined,
  signal: AbortSignal,
) {
  const { frames, endMs, indexed } = await readFrames(source, signal).catch(() => ({
    frames: [],
    endMs: null,
    indexed: true,
  }));
  const pictures: Picture[] = [];
  for (const atMs of new Set(at ?? spacedTimes(durationMs ?? endMs ?? 0))) {
    if (signal.aborted) break;
    // One that does not say how long it is may stay on its last frame.
    if (durationMs !== null && atMs > durationMs) continue;
    const { sinceMs, ...seek } = seekFor(frames, indexed, atMs);
    try {
      await grabFrame(source, scratch, { edge: FRAME_VIEW.edge, quality: 90, ...seek }, signal);
      // Its bytes, as sharp caches files by path and each frame is written to the same one.
      const picture = await fitImage(await readFile(scratch), FRAME_VIEW);
      if (picture) pictures.push({ ...picture, atMs, sinceMs });
    } catch {
      // Past the end, damaged there, or out of time. The other frames are still worth seeing.
    } finally {
      await rm(scratch, { force: true });
    }
  }
  return pictures;
}

/**
 * What an agent can be shown of a file: an image scaled down, or frames of a video, evenly spaced
 * or at the given moments. Empty when it cannot be read, and `busy` when other files took too
 * long. `scratch` is a path for its use. Never throws.
 */
export async function viewMedia(
  source: string,
  file: { kind: AttachmentKind; durationMs: number | null },
  scratch: string,
  at?: readonly number[],
): Promise<Picture[] | 'busy'> {
  const { kind, durationMs } = file;
  if (kind !== 'image' && kind !== 'video') return [];
  let started = false;
  const look = async () => {
    started = true;
    if (kind === 'video')
      return viewFrames(source, durationMs, scratch, at, AbortSignal.timeout(VIEW_MS));
    const picture = await fitImage(source, IMAGE_VIEW);
    return picture ? [{ ...picture, atMs: null, sinceMs: null }] : [];
  };
  const wait = AbortSignal.timeout(VIEW_WAIT_MS);
  return viewInTurn(() => inTurn(look, wait), wait).catch(() => (started ? [] : 'busy'));
}

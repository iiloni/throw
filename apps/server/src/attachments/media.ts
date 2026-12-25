import { execFile } from 'node:child_process';
import { access, rename, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { Attachment, AttachmentKind } from '@throw/shared';
import sharp from 'sharp';
import { z } from 'zod';
import { originalPath, partPath, previewPath } from './storage';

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
  'mov,matroska,webm,avi,mpeg,mpegts,flv,ogg',
  '-max_pixels',
  String(MAX_PIXELS),
];

const NOTHING: MediaInfo = {
  width: null,
  height: null,
  durationMs: null,
  frameRate: null,
  hasPreview: false,
};

let active = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>((resolve) => waiting.push(resolve));
  else active += 1;
  try {
    return await work();
  } finally {
    // A waiting file takes over this one's place.
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  }
}

const execute = promisify(execFile);

/** Runs FFmpeg or ffprobe within the limits, without the server's environment and its secrets. */
async function run(tool: 'ffmpeg' | 'ffprobe', args: string[]) {
  const { stdout } = await execute(
    'sh',
    ['-c', 'ulimit -v "$0"; exec "$@"', String(FFMPEG_MEMORY_KB), tool, ...args],
    {
      env: { PATH: process.env.PATH },
      timeout: TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024,
    },
  );
  return stdout;
}

async function inspectImage(source: string, preview: string): Promise<MediaInfo> {
  const image = sharp(source, { limitInputPixels: MAX_PIXELS, sequentialRead: true }).timeout({
    seconds: TIMEOUT_MS / 1000,
  });
  const { format, autoOrient } = await image.metadata();
  if (!format || !IMAGE_FORMATS.has(format)) return NOTHING;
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
  const hasPreview = await run('ffmpeg', [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-threads',
    '1',
    ...INPUT,
    '-i',
    source,
    '-map',
    '0:v:0',
    '-frames:v',
    '1',
    '-vf',
    `scale=w='min(${PREVIEW_SIZE},iw)':h='min(${PREVIEW_SIZE},ih)':force_original_aspect_ratio=decrease`,
    '-c:v',
    'libwebp',
    '-quality',
    '80',
    '-threads',
    '1',
    '-f',
    'image2',
    '-update',
    '1',
    preview,
  ]).then(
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

const remaking = new Map<string, Promise<boolean>>();
/** Previews this process could not make again, so asking for one repeatedly costs nothing. */
const hopeless = new Set<string>();

/**
 * Makes a preview again that should be there: backups leave them out. Requests for the same
 * one share the work.
 */
export function remakePreview(id: string, kind: AttachmentKind): Promise<boolean> {
  if (hopeless.has(id)) return Promise.resolve(false);
  const running = remaking.get(id);
  if (running) return running;
  const part = partPath(id);
  const work = (async () => {
    // A lost original may yet be restored.
    const found = await access(originalPath(id)).then(
      () => true,
      () => false,
    );
    if (!found) return false;
    const { hasPreview } = await inspectMedia(originalPath(id), kind, part);
    if (hasPreview) await rename(part, previewPath(id));
    else hopeless.add(id);
    return hasPreview;
  })().finally(() => remaking.delete(id));
  remaking.set(id, work);
  return work;
}

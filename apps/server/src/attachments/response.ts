import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { AttachmentKind } from '@throw/shared';

export type Range = { start: number; end: number };

/**
 * The part of a file a `Range` header asks for: `unsatisfiable` when it starts past the end,
 * and null for one the server ignores by sending the whole file, as HTTP allows (several
 * ranges, or something that is not a range).
 */
export function parseRange(value: string, size: number): Range | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const from = match[1] ? Number(match[1]) : null;
  const to = match[2] ? Number(match[2]) : null;
  if (from !== null && to !== null && to < from) return null;
  // Without a start it is the last `to` bytes.
  const start = from ?? Math.max(0, size - (to ?? 0));
  const end = from === null || to === null ? size - 1 : Math.min(size - 1, to);
  return start < size ? { start, end } : 'unsatisfiable';
}

/** RFC 5987: what `encodeURIComponent` leaves alone but a header parameter may not hold. */
const encodeName = (name: string) =>
  encodeURIComponent(name).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * Answers with a file. Whatever was uploaded, it never runs as a page of Throw's: only types
 * that cannot hold a script are shown in place, everything else is a download of plain bytes,
 * the browser may not guess another type, and a page opened from it is sandboxed with nothing
 * allowed.
 */
export async function fileResponse(
  path: string,
  file: { id: string; name: string; kind: AttachmentKind; mimeType: string },
  request: {
    method: string;
    preview: boolean;
    download: boolean;
    range?: string;
    ifRange?: string;
  },
): Promise<Response | null> {
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!handle) return null;
  try {
    const { size } = await handle.stat();
    const { preview } = request;
    const inline = !request.download && (preview || file.kind !== 'file');
    // The bytes under an id never change, which lets a download resume.
    const etag = `"${file.id}${preview ? '-preview' : ''}"`;
    const headers = new Headers({
      'content-type': preview
        ? 'image/webp'
        : file.kind === 'file'
          ? 'application/octet-stream'
          : file.mimeType,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeName(preview ? `${file.name}.webp` : file.name)}`,
      'content-security-policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
      'x-content-type-options': 'nosniff',
      // Nothing may keep a file someone could lose access to. The app keeps its own copies.
      'cache-control': 'private, no-store',
      // The Android app loads files from another origin.
      'cross-origin-resource-policy': 'cross-origin',
      'accept-ranges': 'bytes',
      etag,
    });
    const range =
      request.range && (!request.ifRange || request.ifRange === etag)
        ? parseRange(request.range, size)
        : null;
    if (range === 'unsatisfiable') {
      headers.set('content-range', `bytes */${size}`);
      await handle.close();
      return new Response(null, { status: 416, headers });
    }
    if (range) headers.set('content-range', `bytes ${range.start}-${range.end}/${size}`);
    headers.set('content-length', String(range ? range.end - range.start + 1 : size));
    const status = range ? 206 : 200;
    if (request.method === 'HEAD') {
      await handle.close();
      return new Response(null, { status, headers });
    }
    // The stream closes the file when it ends or the reader goes away.
    const stream = Readable.toWeb(handle.createReadStream(range ?? {}));
    return new Response(stream as ReadableStream<Uint8Array>, { status, headers });
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

import { z } from 'zod';

/**
 * A project's `icon` names an uploaded image as `custom:<hash>` (THR-189), and a bundled icon by
 * its name otherwise. Only the server writes a custom reference, and only for the image it has
 * stored for that project.
 */
export const CUSTOM_PROJECT_ICON_PREFIX = 'custom:';

/** Hex characters of the image's SHA-256 kept in the reference, so it fits `icon`'s 40. */
export const PROJECT_ICON_HASH_LENGTH = 32;

/** The largest stored image. The app sends a 256 px square that is usually a few kilobytes. */
export const MAX_PROJECT_ICON_BYTES = 64 * 1024;

/** The square's side, in pixels, that the app draws an upload into. */
export const PROJECT_ICON_SIZE = 256;

/** The sides the server accepts, so an icon stays small and sharp at every size it is shown. */
export const MIN_PROJECT_ICON_SIDE = 16;
export const MAX_PROJECT_ICON_SIDE = 512;

export const PROJECT_ICON_CONTENT_TYPES = ['image/png', 'image/webp'] as const;
export type ProjectIconContentType = (typeof PROJECT_ICON_CONTENT_TYPES)[number];

export const isCustomProjectIcon = (icon: string | null | undefined): icon is string =>
  typeof icon === 'string' && icon.startsWith(CUSTOM_PROJECT_ICON_PREFIX);

export const customProjectIconRef = (hash: string) => `${CUSTOM_PROJECT_ICON_PREFIX}${hash}`;

/** The hash a custom reference names, or null for a bundled icon. */
export const customProjectIconHash = (icon: string | null | undefined) =>
  isCustomProjectIcon(icon) ? icon.slice(CUSTOM_PROJECT_ICON_PREFIX.length) : null;

/** A stored icon as devices sync it. */
export const projectIconSchema = z.object({
  projectId: z.uuid(),
  workspaceId: z.uuid(),
  hash: z.string().min(1).max(64),
  contentType: z.enum(PROJECT_ICON_CONTENT_TYPES),
  /** The image, base64. */
  data: z.string().min(1),
});
export type StoredProjectIcon = z.infer<typeof projectIconSchema>;

const MAX_BASE64_LENGTH = Math.ceil(MAX_PROJECT_ICON_BYTES / 3) * 4;

/**
 * `PUT /api/projects/:id/icon`: the image, base64. The server reads its type and size from the
 * bytes themselves (`inspectProjectIcon`), so nothing the client says about it is trusted.
 */
export const setProjectIconSchema = z
  .object({
    data: z
      .string()
      .min(1)
      .max(MAX_BASE64_LENGTH)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/, 'Not base64'),
  })
  .strict();
export type SetProjectIcon = z.infer<typeof setProjectIconSchema>;

export type ProjectIconIssue = 'too-large' | 'unsupported' | 'not-square' | 'size';

const ascii = (bytes: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...bytes.subarray(start, start + length));
const u16le = (bytes: Uint8Array, at: number) => bytes[at]! | (bytes[at + 1]! << 8);
const u24le = (bytes: Uint8Array, at: number) => u16le(bytes, at) | (bytes[at + 2]! << 16);
const u32be = (bytes: Uint8Array, at: number) =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Width and height from a PNG's header or a WebP's first chunk, or null for anything else. */
function readImage(bytes: Uint8Array) {
  if (bytes.length >= 24 && PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)) {
    if (ascii(bytes, 12, 4) !== 'IHDR') return null;
    return {
      contentType: 'image/png' as const,
      width: u32be(bytes, 16),
      height: u32be(bytes, 20),
    };
  }
  if (bytes.length >= 30 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const chunk = ascii(bytes, 12, 4);
    const webp = (width: number, height: number) => ({
      contentType: 'image/webp' as const,
      width,
      height,
    });
    // Lossy: a key frame's start code, then 14-bit sizes.
    if (chunk === 'VP8 ') {
      if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      return webp(u16le(bytes, 26) & 0x3fff, u16le(bytes, 28) & 0x3fff);
    }
    // Lossless: a signature byte, then 14-bit sizes less one, packed.
    if (chunk === 'VP8L') {
      if (bytes[20] !== 0x2f) return null;
      const bits = (bytes[21]! | (bytes[22]! << 8) | (bytes[23]! << 16) | (bytes[24]! << 24)) >>> 0;
      return webp((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    // Extended: the canvas's 24-bit sizes less one.
    if (chunk === 'VP8X') return webp(u24le(bytes, 24) + 1, u24le(bytes, 27) + 1);
  }
  return null;
}

/**
 * What an upload holds, judged by its bytes: a square PNG or WebP within the sizes above, or
 * why it is refused.
 */
export function inspectProjectIcon(
  bytes: Uint8Array,
): { contentType: ProjectIconContentType; side: number } | { issue: ProjectIconIssue } {
  if (bytes.length > MAX_PROJECT_ICON_BYTES) return { issue: 'too-large' };
  const image = readImage(bytes);
  if (!image) return { issue: 'unsupported' };
  if (image.width !== image.height) return { issue: 'not-square' };
  if (image.width < MIN_PROJECT_ICON_SIDE || image.width > MAX_PROJECT_ICON_SIDE)
    return { issue: 'size' };
  return { contentType: image.contentType, side: image.width };
}

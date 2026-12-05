import { MAX_PROJECT_ICON_BYTES, PROJECT_ICON_SIZE } from '@throw/shared';

/** What the file input offers. SVG is drawn into a bitmap here and never stored as SVG. */
export const PROJECT_ICON_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/svg+xml';

/** Larger files are refused before decoding, which a phone would do slowly. */
const MAX_SOURCE_BYTES = 10 * 1024 * 1024;

export class ProjectIconError extends Error {}

/**
 * Where an image of `width` by `height` lands in a square of `side`: whole and centred, so a
 * wide logo keeps its ends and a square app icon fills the square.
 */
export function containedRect(width: number, height: number, side: number) {
  const scale = side / Math.max(width, height);
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  return { x: Math.round((side - w) / 2), y: Math.round((side - h) / 2), width: w, height: h };
}

/** The encodings tried in turn until one fits the server's limit. */
export const ENCODINGS: readonly { side: number; type: string; quality?: number }[] = [
  { side: PROJECT_ICON_SIZE, type: 'image/webp', quality: 0.92 },
  { side: PROJECT_ICON_SIZE, type: 'image/png' },
  { side: PROJECT_ICON_SIZE, type: 'image/webp', quality: 0.75 },
  { side: 128, type: 'image/webp', quality: 0.85 },
  { side: 128, type: 'image/png' },
];

async function decode(file: Blob) {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = 'async';
    image.src = url;
    await image.decode();
    // An SVG without a size of its own reports none; draw it at the icon's size.
    const width = image.naturalWidth || PROJECT_ICON_SIZE;
    const height = image.naturalHeight || PROJECT_ICON_SIZE;
    return { image, width, height, release: () => URL.revokeObjectURL(url) };
  } catch {
    URL.revokeObjectURL(url);
    throw new ProjectIconError('That file could not be read as an image.');
  }
}

function encode(canvas: HTMLCanvasElement, type: string, quality?: number) {
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Draws an image file into a small square PNG or WebP for the server. A browser that cannot
 * write WebP hands back PNG, which the server takes as well.
 */
export async function prepareProjectIcon(file: File): Promise<Blob> {
  if (!file.type.startsWith('image/'))
    throw new ProjectIconError('Choose an image: PNG, JPEG, WebP or SVG.');
  if (file.size > MAX_SOURCE_BYTES) throw new ProjectIconError('That image is over 10 MB.');
  const { image, width, height, release } = await decode(file);
  try {
    for (const { side, type, quality } of ENCODINGS) {
      const canvas = document.createElement('canvas');
      canvas.width = side;
      canvas.height = side;
      const context = canvas.getContext('2d');
      if (!context) break;
      context.imageSmoothingQuality = 'high';
      const rect = containedRect(width, height, side);
      context.drawImage(image, rect.x, rect.y, rect.width, rect.height);
      const blob = await encode(canvas, type, quality);
      if (blob && blob.size <= MAX_PROJECT_ICON_BYTES) return blob;
    }
  } catch {
    // A canvas the image tainted cannot be read; nothing else gets here.
  } finally {
    release();
  }
  throw new ProjectIconError('That image could not be made into an icon.');
}

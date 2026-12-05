import { describe, expect, it } from 'vitest';
import {
  CUSTOM_PROJECT_ICON_PREFIX,
  customProjectIconHash,
  customProjectIconRef,
  inspectProjectIcon,
  isCustomProjectIcon,
  MAX_PROJECT_ICON_BYTES,
  PROJECT_ICON_HASH_LENGTH,
  setProjectIconSchema,
} from './projectIcons';
import { projectSchema } from './projects';

/** The header of a PNG of the given size: enough for `inspectProjectIcon`. */
function pngHeader(width: number, height: number) {
  const bytes = new Uint8Array(33);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  bytes.set(
    [...'IHDR'].map((char) => char.charCodeAt(0)),
    12,
  );
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

function webpHeader(chunk: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number) {
  const bytes = new Uint8Array(40);
  const ascii = (text: string, at: number) =>
    bytes.set(
      [...text].map((char) => char.charCodeAt(0)),
      at,
    );
  ascii('RIFF', 0);
  ascii('WEBP', 8);
  ascii(chunk, 12);
  const view = new DataView(bytes.buffer);
  if (chunk === 'VP8 ') {
    bytes.set([0x9d, 0x01, 0x2a], 23);
    view.setUint16(26, width, true);
    view.setUint16(28, height, true);
  } else if (chunk === 'VP8L') {
    bytes[20] = 0x2f;
    view.setUint32(21, (width - 1) | ((height - 1) << 14), true);
  } else {
    view.setUint16(24, (width - 1) & 0xffff, true);
    bytes[26] = (width - 1) >> 16;
    view.setUint16(27, (height - 1) & 0xffff, true);
    bytes[29] = (height - 1) >> 16;
  }
  return bytes;
}

describe('inspectProjectIcon', () => {
  it('reads square PNGs and every kind of WebP from their bytes', () => {
    expect(inspectProjectIcon(pngHeader(256, 256))).toEqual({
      contentType: 'image/png',
      side: 256,
    });
    for (const chunk of ['VP8 ', 'VP8L', 'VP8X'] as const)
      expect(inspectProjectIcon(webpHeader(chunk, 128, 128))).toEqual({
        contentType: 'image/webp',
        side: 128,
      });
  });

  it('refuses other formats, SVG included, whatever they claim to be', () => {
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>');
    expect(inspectProjectIcon(svg)).toEqual({ issue: 'unsupported' });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array(40).fill(0)]);
    expect(inspectProjectIcon(jpeg)).toEqual({ issue: 'unsupported' });
    expect(inspectProjectIcon(new Uint8Array())).toEqual({ issue: 'unsupported' });
  });

  it('refuses images that are not square, too small, too big or too heavy', () => {
    expect(inspectProjectIcon(pngHeader(256, 128))).toEqual({ issue: 'not-square' });
    expect(inspectProjectIcon(pngHeader(8, 8))).toEqual({ issue: 'size' });
    expect(inspectProjectIcon(webpHeader('VP8X', 1024, 1024))).toEqual({ issue: 'size' });
    const heavy = new Uint8Array(MAX_PROJECT_ICON_BYTES + 1);
    heavy.set(pngHeader(256, 256));
    expect(inspectProjectIcon(heavy)).toEqual({ issue: 'too-large' });
  });
});

describe('custom icon references', () => {
  it('fit the icon column and are told apart from bundled names', () => {
    const ref = customProjectIconRef('a'.repeat(PROJECT_ICON_HASH_LENGTH));
    expect(ref.startsWith(CUSTOM_PROJECT_ICON_PREFIX)).toBe(true);
    expect(projectSchema.shape.icon.safeParse(ref).success).toBe(true);
    expect(isCustomProjectIcon(ref)).toBe(true);
    expect(customProjectIconHash(ref)).toBe('a'.repeat(PROJECT_ICON_HASH_LENGTH));
    expect(isCustomProjectIcon('house')).toBe(false);
    expect(customProjectIconHash(null)).toBeNull();
  });

  it('upload bodies are base64 within the size limit', () => {
    expect(setProjectIconSchema.safeParse({ data: 'iVBORw0KGgo=' }).success).toBe(true);
    expect(setProjectIconSchema.safeParse({ data: '<svg>' }).success).toBe(false);
    expect(setProjectIconSchema.safeParse({ data: 'A'.repeat(90_000) }).success).toBe(false);
    expect(setProjectIconSchema.safeParse({ data: 'AAAA', contentType: 'x' }).success).toBe(false);
  });
});

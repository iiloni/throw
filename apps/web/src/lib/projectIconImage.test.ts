import { MAX_PROJECT_ICON_BYTES } from '@throw/shared';
import { expect, it } from 'vitest';
import { containedRect, ENCODINGS, ProjectIconError, prepareProjectIcon } from './projectIconImage';

it('fits an image whole and centred in the square', () => {
  expect(containedRect(512, 512, 256)).toEqual({ x: 0, y: 0, width: 256, height: 256 });
  expect(containedRect(400, 100, 256)).toEqual({ x: 0, y: 96, width: 256, height: 64 });
  expect(containedRect(10, 40, 256)).toEqual({ x: 96, y: 0, width: 64, height: 256 });
  // A tiny source is drawn up to the square too.
  expect(containedRect(16, 16, 256)).toEqual({ x: 0, y: 0, width: 256, height: 256 });
});

it('tries WebP first and ends with smaller squares', () => {
  expect(ENCODINGS[0]).toMatchObject({ type: 'image/webp', side: 256 });
  expect(ENCODINGS.at(-1)!.side).toBeLessThan(256);
  expect(MAX_PROJECT_ICON_BYTES).toBe(65_536);
});

it('refuses files that are not images, or too large, before decoding them', async () => {
  await expect(
    prepareProjectIcon(new File(['hi'], 'notes.txt', { type: 'text/plain' })),
  ).rejects.toBeInstanceOf(ProjectIconError);
  const huge = new File([new Uint8Array(11 * 1024 * 1024)], 'huge.png', { type: 'image/png' });
  await expect(prepareProjectIcon(huge)).rejects.toThrow('over 10 MB');
});

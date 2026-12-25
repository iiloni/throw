import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attachmentKind } from '@throw/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileResponse, parseRange } from './response';

let dir: string;
let path: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'throw-response-'));
  path = join(dir, 'file');
  await writeFile(path, '0123456789');
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const serve = async (
  mimeType: string,
  request: Partial<Parameters<typeof fileResponse>[2]> = {},
  name = 'file',
) =>
  (await fileResponse(
    path,
    { id: 'an-id', name, mimeType, kind: attachmentKind(mimeType) },
    { method: 'GET', preview: false, download: false, ...request },
  ))!;

describe('parseRange', () => {
  it.each([
    ['bytes=0-3', { start: 0, end: 3 }],
    ['bytes=4-', { start: 4, end: 9 }],
    ['bytes=-3', { start: 7, end: 9 }],
    ['bytes=-30', { start: 0, end: 9 }],
    ['bytes=8-100', { start: 8, end: 9 }],
    ['bytes=10-', 'unsatisfiable'],
    ['bytes=-0', 'unsatisfiable'],
    ['bytes=5-4', null],
    ['bytes=0-1,4-5', null],
    ['bytes=-', null],
    ['items=0-1', null],
  ])('reads %s', (header, expected) => {
    expect(parseRange(header, 10)).toEqual(expected);
  });
});

describe('fileResponse', () => {
  it('never lets an upload run as a page', async () => {
    for (const type of ['text/html', 'image/svg+xml', 'application/xhtml+xml', 'application/pdf']) {
      const response = await serve(type);
      expect(response.headers.get('content-type'), type).toBe('application/octet-stream');
      expect(response.headers.get('content-disposition'), type).toMatch(/^attachment;/);
      await response.body?.cancel();
    }
    const image = await serve('image/png');
    expect(image.headers.get('content-type')).toBe('image/png');
    expect(image.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(image.headers.get('x-content-type-options')).toBe('nosniff');
    expect(image.headers.get('content-security-policy')).toContain('sandbox');
    expect(image.headers.get('cache-control')).toBe('private, no-store');
    await image.body?.cancel();
  });

  it('serves the file, a part of it, or only its size', async () => {
    const whole = await serve('video/mp4');
    expect([whole.status, await whole.text()]).toEqual([200, '0123456789']);
    const part = await serve('video/mp4', { range: 'bytes=2-4' });
    expect([part.status, await part.text()]).toEqual([206, '234']);
    expect(part.headers.get('content-range')).toBe('bytes 2-4/10');
    expect(part.headers.get('content-length')).toBe('3');
    const past = await serve('video/mp4', { range: 'bytes=10-' });
    expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10']);
    const head = await serve('video/mp4', { method: 'HEAD' });
    expect([head.headers.get('content-length'), head.body]).toEqual(['10', null]);
  });

  it('resumes only the same file', async () => {
    const etag = (await serve('video/mp4', { method: 'HEAD' })).headers.get('etag')!;
    const same = await serve('video/mp4', { range: 'bytes=8-', ifRange: etag });
    expect([same.status, await same.text()]).toEqual([206, '89']);
    const changed = await serve('video/mp4', { range: 'bytes=8-', ifRange: '"other"' });
    expect([changed.status, await changed.text()]).toEqual([200, '0123456789']);
  });

  it('keeps any name inside its header', async () => {
    const response = await serve('image/png', { download: true }, `a"; b='(*)' größe 😀.png`);
    expect(response.headers.get('content-disposition')).toBe(
      "attachment; filename*=UTF-8''a%22%3B%20b%3D%27%28%2A%29%27%20gr%C3%B6%C3%9Fe%20%F0%9F%98%80.png",
    );
    await response.body?.cancel();
  });

  it('is null without a file', async () => {
    path = join(dir, 'missing');
    expect(await serve('image/png')).toBeNull();
  });
});

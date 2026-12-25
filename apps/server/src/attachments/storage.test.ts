import { mkdir, mkdtemp, readdir, readFile, rm, statfs, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../env';
import { isLastingDir } from '../lib/lastingDir';
import {
  bringBack,
  deleteExpired,
  KEEP_REMOVED_MS,
  listOriginals,
  openOriginal,
  originalPath,
  previewPath,
  receiveFile,
  removedPath,
  requireStorage,
  setAside,
  storageProblem,
  storedIds,
} from './storage';

vi.mock('../lib/lastingDir', () => ({ isLastingDir: vi.fn(async () => true) }));

const A = '0199a0a0-0000-7000-8000-00000000000a';
const B = '0199a0a0-0000-7000-8000-00000000000b';
const configured = env.ATTACHMENTS_DIR;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'throw-attachments-'));
  env.ATTACHMENTS_DIR = dir;
});
afterEach(async () => {
  env.ATTACHMENTS_DIR = configured;
  await rm(dir, { recursive: true, force: true });
});

const body = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
      controller.close();
    },
  });

describe('receiving a file', () => {
  it('writes exactly the announced bytes', async () => {
    const part = await receiveFile(A, body('ab', 'cd'), 4);
    expect(await readFile(part, 'utf8')).toBe('abcd');
    expect(await storedIds()).toEqual([]);
  });

  it('leaves nothing behind of one that is too short, too long or cut off', async () => {
    await expect(receiveFile(A, body('abc'), 4)).rejects.toMatchObject({ code: 'SIZE_MISMATCH' });
    await expect(receiveFile(A, body('abc', 'de'), 4)).rejects.toMatchObject({
      code: 'SIZE_MISMATCH',
    });
    let sent = false;
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(new Error('gone'));
        else controller.enqueue(Buffer.from('ab'));
        sent = true;
      },
    });
    await expect(receiveFile(A, broken, 4)).rejects.toThrow('gone');
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('removed files', () => {
  it('are set aside, come back, and go for good after a week', async () => {
    await writeFile(originalPath(A), 'a');
    await writeFile(previewPath(A), 'preview');
    await setAside(A);
    await setAside(A);
    expect(await storedIds()).toEqual([]);
    expect(await bringBack(A)).toBe(true);
    expect(await bringBack(A)).toBe(true);
    expect(await readFile(originalPath(A), 'utf8')).toBe('a');

    await setAside(A);
    await deleteExpired(Date.now() + KEEP_REMOVED_MS - 60_000);
    expect(await readFile(removedPath(A), 'utf8')).toBe('a');
    await deleteExpired(Date.now() + KEEP_REMOVED_MS + 60_000);
    expect(await bringBack(A)).toBe(false);
  });

  it('count from their removal, however old the file is', async () => {
    await writeFile(originalPath(A), 'a');
    await utimes(originalPath(A), 1, 1);
    await setAside(A);
    await deleteExpired();
    expect(await bringBack(A)).toBe(true);
  });

  it('leave kept files and recent parts alone', async () => {
    await writeFile(originalPath(A), 'a');
    await utimes(originalPath(A), 1, 1);
    await writeFile(join(dir, `${B}.old.tmp`), 'x');
    await utimes(join(dir, `${B}.old.tmp`), 1, 1);
    await writeFile(join(dir, `${B}.new.tmp`), 'x');
    await writeFile(join(dir, 'notes.txt'), 'the operator’s');
    await deleteExpired();
    expect((await readdir(dir)).sort()).toEqual([A, `${B}.new.tmp`, 'notes.txt']);
    expect(await storedIds()).toEqual([A]);
  });
});

describe('listing for a backup', () => {
  it('includes what was removed since the dump began, and opens it there', async () => {
    await writeFile(originalPath(A), 'a');
    await writeFile(originalPath(B), 'bb');
    const start = Date.now() - 1000;
    await setAside(B);
    expect(await listOriginals(dir)).toEqual([{ id: A, size: 1 }]);
    expect(await listOriginals(dir, start)).toEqual([
      { id: A, size: 1 },
      { id: B, size: 2 },
    ]);
    expect(await listOriginals(dir, Date.now() + 60_000)).toEqual([{ id: A, size: 1 }]);
    const handle = await openOriginal(B, dir);
    expect(await handle!.readFile('utf8')).toBe('bb');
    await handle!.close();
    expect(await openOriginal('0199a0a0-0000-7000-8000-00000000000c', dir)).toBeNull();
  });

  it('is empty when there is no directory yet', async () => {
    expect(await listOriginals(join(dir, 'none'), 0)).toEqual([]);
  });
});

describe('storage', () => {
  it('counts what other uploads have yet to write', async () => {
    const { bavail, bsize } = await statfs(dir);
    const nearlyAll = bavail * bsize - 600 * 1024 * 1024;
    let finish = () => {};
    const slow = new ReadableStream<Uint8Array>({
      start(controller) {
        finish = () => controller.close();
      },
    });
    const first = receiveFile(A, slow, nearlyAll);
    await vi.waitFor(async () => expect(await readdir(dir)).toHaveLength(1));
    const other = 200 * 1024 * 1024;
    await expect(requireStorage(other)).rejects.toMatchObject({ code: 'NO_SPACE' });
    finish();
    await expect(first).rejects.toMatchObject({ code: 'SIZE_MISMATCH' });
    await requireStorage(other);
  });

  it('refuses a directory the next update would delete', async () => {
    expect(await storageProblem()).toBeNull();
    vi.mocked(isLastingDir).mockResolvedValue(false);
    expect(await storageProblem()).toMatch(/not on a mounted volume/);
    await expect(requireStorage(1)).rejects.toMatchObject({ code: 'NO_STORAGE' });
    vi.mocked(isLastingDir).mockResolvedValue(true);
  });

  it('refuses a file the disk has no room for', async () => {
    await mkdir(join(dir, 'x'));
    await expect(requireStorage(Number.MAX_SAFE_INTEGER)).rejects.toMatchObject({
      code: 'NO_SPACE',
    });
  });
});

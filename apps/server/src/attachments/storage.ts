import { randomUUID } from 'node:crypto';
import {
  access,
  constants,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  statfs,
  utimes,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { AttachmentRefusal } from '@throw/shared';
import { env } from '../env';
import { isLastingDir } from '../lib/lastingDir';

/**
 * The attachments' files (ADR 0025). In `ATTACHMENTS_DIR`:
 *
 * - `<id>`: the original, byte for byte. Written once and never changed.
 * - `<id>.webp`: its preview, which can always be made again.
 * - `<id>.<random>.tmp`: an upload or a preview still being written.
 * - `.removed/<id>`: an original nothing refers to any more, deleted after a week.
 *
 * Ids come from the database, where they are lower case, never from a request.
 */
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const ORIGINAL = new RegExp(`^${UUID}$`);
/** Whether a file may go by this name. One read from a backup is whatever its author wrote. */
export const isFileId = (id: string) => ORIGINAL.test(id);
const PREVIEW = new RegExp(`^(${UUID})\\.webp$`);
const REMOVED = '.removed';

/**
 * How long a removed file is kept: long enough to undo a removal, and to go back after a
 * restore or a bad update with a backup that holds only the database.
 */
export const KEEP_REMOVED_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long one request may take to arrive. Node's five minutes would cut off a large file on a
 * phone's uplink; 100 MB in this time needs 0.25 Mbit/s.
 */
export const UPLOAD_TIMEOUT_MS = 60 * 60 * 1000;
/** No upload lasts this long, so an older part was abandoned. */
const STALE_PART_MS = 24 * 60 * 60 * 1000;
/** Free space uploads leave alone: Postgres is often on the same disk, and stops without any. */
const SPACE_MARGIN = 512 * 1024 * 1024;

export class AttachmentError extends Error {
  constructor(
    readonly code: AttachmentRefusal,
    message: string,
  ) {
    super(message);
  }
}

export const originalPath = (id: string, dir = env.ATTACHMENTS_DIR) => join(dir, id);
export const previewPath = (id: string, dir = env.ATTACHMENTS_DIR) => join(dir, `${id}.webp`);
export const removedPath = (id: string, dir = env.ATTACHMENTS_DIR) => join(dir, REMOVED, id);
/** A name in the same directory, so a finished file moves into place with a rename. */
export const partPath = (id: string, dir = env.ATTACHMENTS_DIR) =>
  join(dir, `${id}.${randomUUID()}.tmp`);

/**
 * Why files cannot be kept here, for the operator, or null when they can. Checked on every
 * use rather than remembered, so fixing a directory's owner needs no restart.
 */
export async function storageProblem(dir = env.ATTACHMENTS_DIR): Promise<string | null> {
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
  if (!(await isLastingDir(dir, { unknown: false })))
    return `${dir} is not on a mounted volume, so files there would be lost when the container is replaced. Mount one at that path (see docs/deployment.md).`;
  return access(dir, constants.R_OK | constants.W_OK | constants.X_OK).then(
    () => null,
    () =>
      `The server cannot write to ${dir}. Make it writable by the user the server runs as (UID 1000 in the Docker image).`,
  );
}

/** What uploads under way have yet to write, which the free space does not show. */
let expectedBytes = 0;

/** Throws unless files can be kept here now. */
export async function requireDirectory(dir = env.ATTACHMENTS_DIR) {
  if (await storageProblem(dir))
    throw new AttachmentError(
      'NO_STORAGE',
      'This server has nowhere to keep attachments yet. Its operator needs to set that up.',
    );
}

/** Throws unless a file of `size` bytes can be kept here, besides those on their way. */
export async function requireStorage(size: number, dir = env.ATTACHMENTS_DIR) {
  await requireDirectory(dir);
  const space = await statfs(dir);
  if (space.bavail * space.bsize < size + expectedBytes + SPACE_MARGIN)
    throw new AttachmentError('NO_SPACE', 'The server is running out of disk space.');
}

/**
 * Writes an upload to a part file and returns its path, once exactly `expected` bytes have
 * arrived. Memory stays bounded whatever the size, and nothing sees a partial file.
 */
export async function receiveFile(id: string, body: ReadableStream<Uint8Array>, expected: number) {
  await requireStorage(expected);
  let remaining = expected;
  expectedBytes += remaining;
  const part = partPath(id);
  try {
    const handle = await open(part, 'wx', 0o600);
    const reader = body.getReader();
    try {
      const mismatch = () =>
        new AttachmentError('SIZE_MISMATCH', 'The file is not the size that was announced.');
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > remaining) throw mismatch();
        await handle.writeFile(value);
        remaining -= value.byteLength;
        expectedBytes -= value.byteLength;
      }
      if (remaining > 0) throw mismatch();
      // The row says `ready` once this is in place, which must stay true through a power cut.
      await handle.sync();
      return part;
    } finally {
      await handle.close().catch(() => {});
      // Not cancelled: `discardUnread` reads what is left of one that was refused partway.
      reader.releaseLock();
    }
  } catch (error) {
    await rm(part, { force: true });
    throw error;
  } finally {
    expectedBytes -= remaining;
  }
}

/** Makes renames in a directory last through a power cut, as the row that relies on them will. */
export async function syncDir(dir = env.ATTACHMENTS_DIR) {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Sets a file aside instead of deleting it. Its time becomes the time of removal, set before
 * the move so that an interrupted one is never taken for old.
 */
export async function setAside(id: string, dir = env.ATTACHMENTS_DIR) {
  await rm(previewPath(id, dir), { force: true });
  const now = new Date();
  try {
    await utimes(originalPath(id, dir), now, now);
    await mkdir(join(dir, REMOVED), { recursive: true, mode: 0o700 });
    await rename(originalPath(id, dir), removedPath(id, dir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

const isFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  );

/** Makes sure a file is in its place, taking it back if it was set aside. False if it is gone. */
export async function bringBack(id: string, dir = env.ATTACHMENTS_DIR) {
  if (await isFile(originalPath(id, dir))) return true;
  const found = await rename(removedPath(id, dir), originalPath(id, dir)).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );
  if (found) await syncDir(dir);
  return found;
}

const namesIn = (dir: string) =>
  readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });

/** The ids that have an original or a preview here. */
export async function storedIds(dir = env.ATTACHMENTS_DIR) {
  const ids = new Set<string>();
  for (const name of await namesIn(dir)) {
    const id = ORIGINAL.test(name) ? name : PREVIEW.exec(name)?.[1];
    if (id) ids.add(id);
  }
  return [...ids];
}

/** Deletes what was set aside long enough ago, and parts of uploads that never finished. */
export async function deleteExpired(now = Date.now(), dir = env.ATTACHMENTS_DIR) {
  const expired = async (path: string, age: number) => {
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && now - info.mtimeMs > age) await rm(path, { force: true });
  };
  for (const name of await namesIn(join(dir, REMOVED)))
    if (ORIGINAL.test(name)) await expired(join(dir, REMOVED, name), KEEP_REMOVED_MS);
  for (const name of await namesIn(dir))
    if (name.endsWith('.tmp')) await expired(join(dir, name), STALE_PART_MS);
}

export type StoredFile = { id: string; size: number };

/**
 * The originals here, for a backup. With `removedSince`, also those set aside since then: a
 * database dump started at that time still names them.
 */
export async function listOriginals(dir: string, removedSince?: number): Promise<StoredFile[]> {
  const files = new Map<string, StoredFile>();
  const add = async (from: string, since = 0) => {
    for (const name of await namesIn(from)) {
      if (!ORIGINAL.test(name)) continue;
      const info = await stat(join(from, name)).catch(() => null);
      if (info?.isFile() && info.mtimeMs >= since) files.set(name, { id: name, size: info.size });
    }
  };
  await add(dir);
  if (removedSince !== undefined) {
    // In this order, and the first again, a file that is moved either way meanwhile is seen.
    await add(join(dir, REMOVED), removedSince);
    await add(dir);
  }
  return [...files.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Opens an original for a backup, wherever it is by now. Null if it is gone. */
export async function openOriginal(id: string, dir: string) {
  for (const path of [originalPath(id, dir), removedPath(id, dir), originalPath(id, dir)]) {
    const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (handle) return handle;
  }
  return null;
}

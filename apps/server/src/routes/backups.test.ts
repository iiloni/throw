import { mkdtemp, readdir, rm, statfs } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app';
import { backupConfig } from '../backups/config';
import { isRestoring } from '../backups/service';
import { backupRoutes } from './backups';

vi.mock('node:fs/promises', async (actual) => {
  const fs = await actual<typeof import('node:fs/promises')>();
  return { ...fs, statfs: vi.fn(fs.statfs) };
});

vi.mock('../backups/service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../backups/service')>()),
  isRestoring: vi.fn(() => false),
}));

const app = createApp();
const backup = 'throw-backup-2026-10-01_03-04-05-manual.zip';

afterEach(() => vi.mocked(isRestoring).mockReturnValue(false));

describe('server backups api', () => {
  it('answers nobody who is not signed in', async () => {
    for (const [method, path] of [
      ['GET', ''],
      ['POST', ''],
      ['PUT', '/schedule'],
      ['POST', '/upload'],
      ['GET', `/${backup}/access`],
      ['DELETE', `/${backup}`],
      ['POST', `/${backup}/restore`],
    ] as const) {
      const res = await app.request(`/api/admin/backups${path}`, {
        method,
        headers: { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) },
      });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('does not hand out a backup for a missing or made-up ticket', async () => {
    for (const query of ['', '?access=', '?access=bm90LWEtdGlja2V0.c2lnbmF0dXJl']) {
      const res = await app.request(`/api/admin/backups/${backup}/download${query}`);
      expect(res.status, query).toBe(401);
    }
  });

  it('turns every request away while a restore runs, except the health check', async () => {
    vi.mocked(isRestoring).mockReturnValue(true);
    for (const path of ['/api/tasks', '/api/shapes/tasks?offset=-1', '/api/admin/backups']) {
      const res = await app.request(path);
      expect(res.status, path).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('3');
    }
    // The server is up, only busy: whatever watches its health must not replace it mid-restore.
    expect((await app.request('/api/health')).status).toBe(200);
  });
});

describe('uploading a backup', () => {
  const MB = 1024 * 1024;
  /** Sends a file as `curl --upload-file -` does, which never says how large it will be. */
  async function upload(megabytes: number, headers: Record<string, string> = {}) {
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < megabytes) controller.enqueue(new Uint8Array(MB));
        else controller.close();
      },
    });
    const request = new Request('http://server/upload', {
      method: 'POST',
      headers,
      body,
      duplex: 'half',
    } as RequestInit);
    const response = await backupRoutes.request(request);
    return { status: response.status, body: await response.json(), sent };
  }

  it('stops one that would fill the disk, whether or not it says its size', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'throw-upload-'));
    const before = backupConfig.backupsDir;
    backupConfig.backupsDir = dir;
    // Room for 8 MB beside what is left free for the database.
    vi.mocked(statfs).mockResolvedValue({ bavail: 40, bsize: MB } as never);
    try {
      const full = { error: 'There is not enough free space for this backup.' };
      const unannounced = await upload(30);
      expect(unannounced).toMatchObject({ status: 507, body: full });
      expect(unannounced.sent).toBeLessThan(15);
      expect(await upload(30, { 'content-length': String(30 * MB) })).toMatchObject({
        status: 507,
        body: full,
      });
      // One that fits is looked at.
      expect(await upload(2)).toMatchObject({
        status: 400,
        body: { error: 'It is not a zip archive.' },
      });
      expect(await readdir(join(dir, '.tmp'))).toEqual([]);
    } finally {
      backupConfig.backupsDir = before;
      vi.mocked(statfs).mockReset();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

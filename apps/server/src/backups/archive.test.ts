import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  absentAttachments,
  DATABASE,
  extractAttachments,
  extractFile,
  openArchive,
  verifyArchive,
  writeArchive,
} from './archive';
import { ZipWriter } from './zip';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'throw-archive-'));
});
afterEach(() => rm(dir, { recursive: true, force: true }));
async function backup(attachments: Parameters<typeof writeArchive>[1]['attachments'] = null) {
  const dumpFile = join(dir, 'dump');
  await writeFile(dumpFile, 'PGDMP pretend dump');
  const path = join(dir, 'backup.zip');
  const manifest = await writeArchive(path, {
    kind: 'manual',
    createdAt: new Date(),
    appVersion: '0.1.0',
    secret: 'test-secret',
    dumpFile,
    attachments,
    database: { postgres: '17', migrations: 1, latestMigration: 1, users: 2, tasks: 14 },
  });
  return { path, manifest };
}
/** An archive with these members, and a manifest that lists some of them. */
async function forge(manifest: object, members: Record<string, string>) {
  const path = join(dir, 'forged.zip');
  await rm(path, { force: true });
  const writer = await ZipWriter.create(path);
  for (const [name, content] of Object.entries(members))
    await writer.add(name, content.length, [Buffer.from(content)]);
  const encoded = Buffer.from(JSON.stringify(manifest));
  await writer.add('manifest.json', encoded.length, [encoded]);
  await writer.finish();
  return path;
}

const FILE = '0199a0a0-0000-7000-8000-00000000000a';
const GONE = '0199a0a0-0000-7000-8000-00000000000b';

describe('Throw backup archives', () => {
  it('verifies and extracts the complete database dump', async () => {
    const { path, manifest } = await backup();
    expect(manifest.format).toBe('throw-backup');
    expect(Object.keys(manifest.files)).toEqual([DATABASE]);
    const archive = await verifyArchive(path);
    await extractFile(archive, DATABASE, join(dir, 'restored'));
    expect(await readFile(join(dir, 'restored'), 'utf8')).toBe('PGDMP pretend dump');
  });
  it('rejects changed bytes even when the member size still matches', async () => {
    const { path } = await backup();
    const bytes = await readFile(path);
    bytes.write('BROKE', bytes.indexOf('PGDMP'));
    await writeFile(path, bytes);
    await openArchive(path);
    await expect(verifyArchive(path)).rejects.toThrow(/checksum/);
  });
  it('rejects unexpected members and Catch archives', async () => {
    const { manifest } = await backup();
    for (const foreign of [false, true]) {
      const path = join(dir, `${foreign}.zip`);
      const writer = await ZipWriter.create(path);
      const dump = Buffer.from('PGDMP pretend dump');
      await writer.add(DATABASE, dump.length, [dump]);
      const encoded = Buffer.from(
        JSON.stringify({ ...manifest, ...(foreign ? { format: 'catch-backup' } : {}) }),
      );
      await writer.add('manifest.json', encoded.length, [encoded]);
      if (!foreign) await writer.add('../outside', 1, [Buffer.from('x')]);
      await writer.finish();
      await expect(openArchive(path)).rejects.toThrow();
    }
  });

  it('holds attachments and puts back the ones a server lacks', async () => {
    const from = join(dir, 'from');
    const to = join(dir, 'to');
    await mkdir(from);
    await writeFile(join(from, FILE), 'photo');
    // The second file went for good after it was listed.
    const { path, manifest } = await backup({
      dir: from,
      missing: 2,
      files: [
        { id: FILE, size: 5 },
        { id: GONE, size: 9 },
      ],
    });
    expect(manifest.attachments).toEqual({ included: true, count: 1, bytes: 5, missing: 2 });
    const archive = await verifyArchive(path);
    const absent = await absentAttachments(archive, to);
    expect(absent).toEqual([{ id: FILE, size: 5 }]);
    await extractAttachments(archive, absent, to);
    expect(await readFile(join(to, FILE), 'utf8')).toBe('photo');
    expect(await absentAttachments(archive, to)).toEqual([]);
    // One cut short by a full disk is not taken for the file.
    await writeFile(join(to, FILE), 'pho');
    expect(await absentAttachments(archive, to)).toEqual([{ id: FILE, size: 5 }]);
  });

  it('reads a version 1 archive, from before attachments', async () => {
    const { manifest } = await backup();
    const { attachments: _, ...older } = { ...manifest, formatVersion: 1 };
    const path = await forge(older, { [DATABASE]: 'PGDMP pretend dump' });
    const archive = await verifyArchive(path);
    expect(archive.manifest.attachments).toEqual({
      included: false,
      count: 0,
      bytes: 0,
      missing: 0,
    });
    expect(await absentAttachments(archive, dir)).toEqual([]);
  });

  it('refuses a later version, and members attachments may not be named', async () => {
    const { manifest } = await backup();
    const dump = { [DATABASE]: 'PGDMP pretend dump' };
    await expect(openArchive(await forge({ ...manifest, formatVersion: 3 }, dump))).rejects.toThrow(
      /newer version/,
    );
    const entry = { size: 1, sha256: createHash('sha256').update('x').digest('hex') };
    for (const [name, included] of [
      ['attachments/../../escape', true],
      [`attachments/${FILE}.webp`, true],
      [`attachments/${FILE.toUpperCase()}`, true],
      // A manifest that says it has none.
      [`attachments/${FILE}`, false],
    ] as const) {
      const changed = {
        ...manifest,
        attachments: { included, count: 1, bytes: 1 },
        files: { ...manifest.files, [name]: entry },
      };
      await expect(openArchive(await forge(changed, { ...dump, [name]: 'x' }))).rejects.toThrow();
    }
  });
});

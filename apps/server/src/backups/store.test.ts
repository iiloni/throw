import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BACKUP_SCHEDULE } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrationsFolder } from '../db/migrations';
import { writeArchive } from './archive';
import {
  type BackupConfig,
  backupPath,
  clearStaleWork,
  deleteBackup,
  describeBackup,
  freeBackupName,
  importBackup,
  listBackups,
  pruneBackups,
  readSchedule,
  workDir,
  writeSchedule,
  writeState,
} from './store';

let dir: string;
let config: BackupConfig;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'throw-store-'));
  config = {
    databaseUrl: 'postgres://unused',
    attachmentsDir: join(dir, 'attachments'),
    backupsDir: join(dir, 'backups'),
    migrationsFolder,
    secret: 'a-secret',
    appVersion: null,
  };
  await mkdir(config.backupsDir);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

async function archive(path: string, { latestMigration = 1, secret = 'a-secret' } = {}) {
  const dumpFile = join(dir, 'dump');
  await writeFile(dumpFile, 'dump');
  await writeArchive(path, {
    kind: 'manual',
    createdAt: new Date('2026-09-30T10:00:00Z'),
    appVersion: '0.4.0',
    secret,
    database: {
      postgres: '17',
      migrations: 1,
      latestMigration,
      users: 1,
      tasks: 3,
    },
    dumpFile,
    attachments: null,
  });
}

const names = async () => (await readdir(config.backupsDir)).sort();

describe('the backups directory', () => {
  it('only reaches files named like backups', () => {
    expect(backupPath(config.backupsDir, 'throw-backup-2026-10-01_03-00-00-manual.zip')).toBe(
      join(config.backupsDir, 'throw-backup-2026-10-01_03-00-00-manual.zip'),
    );
    for (const name of ['../secrets', 'schedule.json', '/etc/passwd', '']) {
      expect(() => backupPath(config.backupsDir, name)).toThrow('There is no such backup.');
    }
  });

  it('lists backups newest first with what their manifests say', async () => {
    await archive(join(config.backupsDir, 'throw-backup-2026-09-30_10-00-00-manual.zip'));
    await writeFile(join(config.backupsDir, 'throw-backup-2026-10-01_03-00-00-scheduled.zip'), 'x');
    await writeFile(join(config.backupsDir, 'unrelated.txt'), 'x');

    const backups = await listBackups(config);
    expect(backups.map((backup) => backup.name)).toEqual([
      'throw-backup-2026-10-01_03-00-00-scheduled.zip',
      'throw-backup-2026-09-30_10-00-00-manual.zip',
    ]);
    // A file that is not an archive is still listed, so it can be seen and removed.
    expect(backups[0]).toMatchObject({ kind: 'scheduled', problem: 'It is not a zip archive.' });
    expect(backups[1]).toMatchObject({
      kind: 'manual',
      createdAt: '2026-09-30T10:00:00.000Z',
      appVersion: '0.4.0',
      users: 1,
      tasks: 3,
      includesAttachments: false,
      attachments: 0,
      secretMatches: true,
      problem: null,
    });
  });

  it('flags a backup from a newer Throw, or from under another secret', async () => {
    const newer = 'throw-backup-2026-09-30_10-00-00-manual.zip';
    await archive(join(config.backupsDir, newer), { latestMigration: Number.MAX_SAFE_INTEGER });
    expect((await describeBackup(config, newer)).problem).toMatch(/newer version of Throw/);

    const moved = 'throw-backup-2026-09-30_10-00-00-manual-1.zip';
    await archive(join(config.backupsDir, moved), { secret: 'the old secret' });
    expect(await describeBackup(config, moved)).toMatchObject({
      secretMatches: false,
      problem: null,
    });
  });

  it('prunes one kind at a time, oldest first', async () => {
    for (const name of [
      'throw-backup-2026-09-28_03-00-00-scheduled.zip',
      'throw-backup-2026-09-29_03-00-00-scheduled.zip',
      'throw-backup-2026-09-30_03-00-00-scheduled.zip',
      'throw-backup-2026-09-01_12-00-00-manual.zip',
      'throw-backup-2026-09-02_12-00-00-update.zip',
    ]) {
      await writeFile(join(config.backupsDir, name), 'x');
    }
    expect(await pruneBackups(config.backupsDir, 'scheduled', 2)).toEqual([
      'throw-backup-2026-09-28_03-00-00-scheduled.zip',
    ]);
    expect(await names()).toEqual([
      'throw-backup-2026-09-01_12-00-00-manual.zip',
      'throw-backup-2026-09-02_12-00-00-update.zip',
      'throw-backup-2026-09-29_03-00-00-scheduled.zip',
      'throw-backup-2026-09-30_03-00-00-scheduled.zip',
    ]);
  });

  it('prunes the oldest of several made in the same second', async () => {
    const at = new Date('2026-10-01T03:00:00Z');
    const made: string[] = [];
    for (let i = 0; i < 12; i++) {
      made.push(await freeBackupName(config.backupsDir, 'update', at));
      await writeFile(join(config.backupsDir, made[i]!), 'x');
    }
    await pruneBackups(config.backupsDir, 'update', 2);
    expect(await names()).toEqual(made.slice(-2).sort());
  });

  it('never names a new backup after an existing one', async () => {
    const at = new Date('2026-10-01T03:00:00Z');
    const first = await freeBackupName(config.backupsDir, 'manual', at);
    await writeFile(join(config.backupsDir, first), 'x');
    expect(await freeBackupName(config.backupsDir, 'manual', at)).toBe(
      'throw-backup-2026-10-01_03-00-00-manual-1.zip',
    );
    await deleteBackup(config.backupsDir, first);
    await expect(deleteBackup(config.backupsDir, first)).rejects.toThrow(
      'There is no such backup.',
    );
  });

  it('takes in a verified archive as an upload, and refuses anything else', async () => {
    const add = (file: string) => importBackup(config, createReadStream(join(dir, file)));
    await archive(join(dir, 'upload.zip'));
    const name = await add('upload.zip');
    expect(name).toBe('throw-backup-2026-09-30_10-00-00-upload.zip');
    expect(await describeBackup(config, name)).toMatchObject({ kind: 'upload', tasks: 3 });

    await writeFile(join(dir, 'junk.zip'), 'junk');
    await expect(add('junk.zip')).rejects.toThrow('It is not a zip archive.');
    expect(await readdir(join(config.backupsDir, '.tmp'))).toEqual([]);
    expect(await listBackups(config)).toHaveLength(1);
  });

  it('clears what an interrupted operation left, once it is old', async () => {
    const fresh = await workDir(config.backupsDir);
    const stale = await workDir(config.backupsDir);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // A directory keeps the time its last file was added, however long that takes to write.
    const slow = await workDir(config.backupsDir);
    await writeFile(join(slow, 'archive.zip'), 'still growing');
    await writeFile(join(stale, 'data.sql'), 'left');
    await utimes(join(stale, 'data.sql'), yesterday, yesterday);
    for (const path of [slow, stale]) await utimes(path, yesterday, yesterday);
    await clearStaleWork(config.backupsDir);
    expect((await readdir(join(config.backupsDir, '.tmp'))).sort()).toEqual(
      [fresh, slow].map((path) => path.split('/').at(-1)).sort(),
    );
  });

  it('leaves no temporary file when it cannot write what it remembers', async () => {
    // Nothing can be renamed to a directory.
    await mkdir(join(config.backupsDir, 'update.json'));
    await expect(writeState(config.backupsDir, 'update.json', {})).rejects.toThrow();
    expect(await names()).toEqual(['update.json']);
  });

  it('keeps the schedule in the directory, off until set', async () => {
    expect(await readSchedule(config.backupsDir)).toEqual({
      schedule: DEFAULT_BACKUP_SCHEDULE,
      lastRunDate: null,
      ran: false,
    });
    const state = {
      schedule: { ...DEFAULT_BACKUP_SCHEDULE, enabled: true, time: '04:30', keep: 14 },
      lastRunDate: '2026-10-01',
      ran: true,
    };
    await writeSchedule(config.backupsDir, state);
    expect(await readSchedule(config.backupsDir)).toEqual(state);
    expect(await listBackups(config)).toEqual([]);
  });
});

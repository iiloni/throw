import type { BackupItem } from '@throw/shared';
import { DEFAULT_BACKUP_SCHEDULE } from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../db/client';
import { BackupError } from './errors';
import { createBackup, type RestoreOutcome, restoreBackup } from './operations';
import {
  backupOverview,
  isBusy,
  runBackup,
  runDueBackup,
  runRestore,
  saveSchedule,
} from './service';
import { destinationStatus, listBackups, readSchedule, writeSchedule } from './store';

vi.mock('./operations', () => ({ createBackup: vi.fn(), restoreBackup: vi.fn() }));
vi.mock('./store', async (actual) => ({
  ...(await actual<typeof import('./store')>()),
  listBackups: vi.fn(),
  destinationStatus: vi.fn(),
  readSchedule: vi.fn(async () => ({
    schedule: DEFAULT_BACKUP_SCHEDULE,
    lastRunDate: null,
    ran: false,
  })),
  writeSchedule: vi.fn(async () => {}),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const item = (name: string): BackupItem => ({
  name,
  kind: 'manual',
  createdAt: '2026-10-01T03:04:05.000Z',
  size: 1,
  appVersion: null,
  users: 1,
  tasks: 0,
  includesAttachments: true,
  attachments: 0,
  missingAttachments: 0,
  secretMatches: true,
  problem: null,
});

const destination = { freeBytes: 1, sameDiskAsData: true, persistent: true };

beforeEach(() => {
  vi.mocked(destinationStatus).mockResolvedValue(destination);
});

describe('backupOverview', () => {
  it('still says a backup is running when it finishes while the disk is read', async () => {
    const archive = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(archive.promise);
    const backup = runBackup('manual');

    // The listing is read before the archive is in place, and the backup ends meanwhile.
    const listing = deferred<BackupItem[]>();
    vi.mocked(listBackups).mockReturnValueOnce(listing.promise);
    const polled = backupOverview();
    archive.resolve('throw-backup-2026-10-01_03-04-05-manual.zip');
    await backup;
    expect(isBusy()).toBe(false);
    listing.resolve([]);

    const torn = await polled;
    expect(torn.backups).toEqual([]);
    expect(torn.running).toMatchObject({ kind: 'backup' });
    expect(torn.lastBackup).toBeNull();

    // The next poll sees it done, with its archive listed.
    vi.mocked(listBackups).mockResolvedValueOnce([
      item('throw-backup-2026-10-01_03-04-05-manual.zip'),
    ]);
    const done = await backupOverview();
    expect(done.running).toBeNull();
    expect(done.lastBackup).toMatchObject({
      name: 'throw-backup-2026-10-01_03-04-05-manual.zip',
      error: null,
    });
    expect(done.backups.map(({ name }) => name)).toEqual([done.lastBackup!.name]);
  });

  it('still says a restore is running when it finishes while the disk is read', async () => {
    const outcome = deferred<RestoreOutcome>();
    vi.mocked(restoreBackup).mockReturnValueOnce(outcome.promise);
    const restore = runRestore('throw-backup-2026-10-01_03-04-05-manual.zip', null);

    const place = deferred<typeof destination>();
    vi.mocked(listBackups).mockResolvedValueOnce([]);
    vi.mocked(destinationStatus).mockReturnValueOnce(place.promise);
    const polled = backupOverview();
    outcome.resolve({
      manifest: {} as RestoreOutcome['manifest'],
      safetyBackup: 'throw-backup-2026-10-02_03-04-05-pre-restore.zip',
      missingAttachments: 0,
    });
    await restore;
    expect(isBusy()).toBe(false);
    place.resolve(destination);

    const torn = await polled;
    expect(torn.running).toMatchObject({ kind: 'restore' });
    expect(torn.lastRestore).toBeNull();
  });
});

it('does not call a restore that is done a failure when the admin cannot stay signed in', async () => {
  vi.mocked(restoreBackup).mockResolvedValueOnce({
    manifest: {} as RestoreOutcome['manifest'],
    safetyBackup: null,
    missingAttachments: 0,
  });
  vi.spyOn(db, 'select').mockImplementationOnce(() => {
    throw new Error('The connection was lost');
  });
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  await runRestore('throw-backup-2026-10-01_03-04-05-manual.zip', { userId: 'ada' } as never);
  expect(logged).toHaveBeenCalled();
  logged.mockRestore();
  vi.mocked(listBackups).mockResolvedValueOnce([]);
  expect((await backupOverview()).lastRestore).toMatchObject({ error: null });
});

describe('the daily schedule', () => {
  const schedule = { enabled: true, time: '23:30', timeZone: 'UTC', keep: 7 };

  it('starts the next time its time comes, and never twice in a day', async () => {
    const saved = async (
      before: Partial<typeof schedule>,
      lastRunDate: string | null,
      at: string,
      ran = true,
    ) => {
      vi.mocked(readSchedule).mockResolvedValueOnce({
        schedule: { ...schedule, ...before },
        lastRunDate,
        ran,
      });
      await saveSchedule(schedule, new Date(at));
      return vi.mocked(writeSchedule).mock.lastCall![1].lastRunDate;
    };
    // Turned on in the morning: due tonight, and not for the night before.
    expect(await saved({ enabled: false }, null, '2026-10-05T08:00:00Z')).toBe('2026-10-04');
    expect(await saved({ enabled: false }, '2026-01-01', '2026-10-05T23:45:00Z')).toBe(
      '2026-10-05',
    );
    // Moved to tonight after today's has run.
    expect(await saved({ time: '03:00' }, '2026-10-05', '2026-10-05T08:00:00Z')).toBe('2026-10-05');
    // Turned on at 08:00 with a time that had passed, then moved to tonight: none has run today.
    expect(await saved({ time: '03:00' }, '2026-10-05', '2026-10-05T08:01:00Z', false)).toBe(
      '2026-10-04',
    );
    // Another change leaves last night's, which was missed, due.
    expect(await saved({ keep: 3 }, '2026-10-03', '2026-10-05T08:00:00Z')).toBe('2026-10-03');
  });

  it('tries a day once, also when it cannot note that', async () => {
    vi.mocked(readSchedule).mockResolvedValue({ schedule, lastRunDate: '2026-10-03', ran: true });
    vi.mocked(writeSchedule).mockRejectedValue(new Error('EROFS: read-only file system'));
    vi.mocked(createBackup).mockReset();
    vi.mocked(createBackup).mockRejectedValue(new BackupError('The server cannot write there.'));
    await expect(runDueBackup(new Date('2026-10-05T07:00:00Z'))).rejects.toThrow(/cannot write/);
    await runDueBackup(new Date('2026-10-05T07:01:00Z'));
    expect(createBackup).toHaveBeenCalledTimes(1);
    vi.mocked(listBackups).mockResolvedValueOnce([]);
    expect((await backupOverview()).lastBackup?.error).toBe('The server cannot write there.');
    await expect(runDueBackup(new Date('2026-10-05T23:30:00Z'))).rejects.toThrow(/cannot write/);
  });
});

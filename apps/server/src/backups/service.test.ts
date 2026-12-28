import type { BackupItem } from '@throw/shared';
import { DEFAULT_BACKUP_SCHEDULE } from '@throw/shared';
import postgres from 'postgres';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../db/client';
import { BackupError } from './errors';
import { createBackup, type RestoreOutcome, restoreBackup } from './operations';
import { dropLeftScratch } from './postgres';
import {
  backupOverview,
  isBusy,
  runBackup,
  runDueBackup,
  runRestore,
  saveSchedule,
  startBackupSchedule,
} from './service';
import {
  destinationStatus,
  listBackups,
  readSchedule,
  type ScheduleState,
  writeSchedule,
} from './store';

vi.mock('./operations', () => ({ createBackup: vi.fn(), restoreBackup: vi.fn() }));
vi.mock('./postgres', () => ({ dropLeftScratch: vi.fn(async () => {}) }));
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

describe('clearing up after a restore that was cut off', () => {
  const NAME = 'throw-backup-2026-10-01_03-04-05-manual.zip';
  const outcome: RestoreOutcome = {
    manifest: {} as RestoreOutcome['manifest'],
    safetyBackup: null,
    missingAttachments: 0,
  };
  const looks = () => vi.mocked(dropLeftScratch).mock.calls.length;
  const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(dropLeftScratch).mockReset().mockResolvedValue();
    vi.mocked(createBackup).mockReset();
    vi.mocked(restoreBackup).mockReset();
    vi.mocked(readSchedule).mockResolvedValue({
      schedule: DEFAULT_BACKUP_SCHEDULE,
      lastRunDate: null,
      ran: false,
    });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('looks again in the minutes after a start, and then no more', async () => {
    startBackupSchedule();
    expect(looks()).toBe(1);
    await minutes(2);
    expect(looks()).toBe(3);
    await minutes(60);
    expect(looks()).toBe(5);
  });

  it('does not count the times that Postgres could not be asked', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(dropLeftScratch).mockRejectedValue(new Error('connect ECONNREFUSED'));
    startBackupSchedule();
    await minutes(10);
    expect(looks()).toBe(11);
    expect(logged).toHaveBeenCalledTimes(11);
    logged.mockRestore();
    vi.mocked(dropLeftScratch).mockResolvedValue();
    await minutes(60);
    expect(looks()).toBe(16);
  });

  it('counts the times that Postgres refused, which it would each minute from then on', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const answer = (code: string) =>
      Object.assign(Object.create(postgres.PostgresError.prototype), { code }) as Error;
    // Still starting, or out of reach of a pooler, and then a session that this user may not end.
    for (const code of ['57P03', '08P01'])
      vi.mocked(dropLeftScratch).mockRejectedValueOnce(answer(code));
    vi.mocked(dropLeftScratch).mockRejectedValue(answer('42501'));
    startBackupSchedule();
    await minutes(60);
    expect(looks()).toBe(7);
    logged.mockRestore();
  });

  it('looks again after a restore here, which may have lost its connection', async () => {
    startBackupSchedule();
    await minutes(60);
    const before = looks();
    vi.mocked(restoreBackup).mockRejectedValueOnce(new BackupError('The connection was lost.'));
    await runRestore(NAME, null);
    await minutes(60);
    expect(looks()).toBe(before + 5);
  });

  it('does not look while a backup or a restore runs', async () => {
    startBackupSchedule();
    const backup = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(backup.promise);
    const backingUp = runBackup('manual');
    await minutes(10);
    expect(looks()).toBe(1);
    backup.resolve(NAME);
    await backingUp;

    const restore = deferred<RestoreOutcome>();
    vi.mocked(restoreBackup).mockReturnValueOnce(restore.promise);
    const restoring = runRestore(NAME, null);
    await minutes(10);
    expect(looks()).toBe(1);
    restore.resolve(outcome);
    await restoring;
    await minutes(1);
    expect(looks()).toBe(2);
  });

  it('is done before the next look, a backup or a restore begins', async () => {
    const look = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(look.promise);
    startBackupSchedule();
    await minutes(3);
    expect(looks()).toBe(1);

    vi.mocked(restoreBackup).mockResolvedValueOnce(outcome);
    const restoring = runRestore(NAME, null);
    // Claimed at once all the same: requests are turned away, and nothing else can start.
    expect(isBusy()).toBe(true);
    await minutes(1);
    expect(restoreBackup).not.toHaveBeenCalled();
    look.resolve();
    await restoring;
    expect(restoreBackup).toHaveBeenCalledTimes(1);

    const next = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(next.promise);
    await minutes(1);
    vi.mocked(createBackup).mockResolvedValueOnce(NAME);
    const backingUp = runBackup('manual');
    await minutes(1);
    expect(createBackup).not.toHaveBeenCalled();
    next.resolve();
    expect(await backingUp).toBe(NAME);
  });
});

describe('stopping the server', () => {
  const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
  // Due since the day before. Recorded as run and then cut off, it would be lost.
  const due: ScheduleState = {
    schedule: { ...DEFAULT_BACKUP_SCHEDULE, enabled: true },
    lastRunDate: '2026-01-01',
    ran: true,
  };

  beforeEach(() => {
    vi.mocked(dropLeftScratch).mockReset().mockResolvedValue();
    vi.mocked(readSchedule).mockReset().mockResolvedValue({
      schedule: DEFAULT_BACKUP_SCHEDULE,
      lastRunDate: null,
      ran: false,
    });
    vi.mocked(writeSchedule).mockReset().mockResolvedValue();
    vi.mocked(createBackup).mockReset();
  });

  it('waits for a backup under way', async () => {
    const schedule = startBackupSchedule();
    const archive = deferred<string>();
    vi.mocked(createBackup).mockReturnValueOnce(archive.promise);
    const backup = runBackup('manual');
    const stopped = vi.fn();
    const stopping = schedule.stop().then(stopped);
    await pause();
    expect(stopped).not.toHaveBeenCalled();
    archive.resolve('throw-backup-2026-10-01_03-04-05-manual.zip');
    await backup;
    await stopping;
  });

  it('starts no scheduled backup any more, also not one it was about to', async () => {
    const state = deferred<ScheduleState>();
    vi.mocked(readSchedule).mockReturnValueOnce(state.promise);
    const schedule = startBackupSchedule();
    await schedule.stop();
    state.resolve(due);
    await pause();
    expect(createBackup).not.toHaveBeenCalled();
    expect(writeSchedule).not.toHaveBeenCalled();
  });

  it('gives up a scheduled backup that still waits to begin', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const look = deferred<void>();
    vi.mocked(dropLeftScratch).mockReturnValueOnce(look.promise);
    vi.mocked(readSchedule).mockResolvedValueOnce(due);
    const schedule = startBackupSchedule();
    await pause();
    expect(isBusy()).toBe(true);
    const stopping = schedule.stop();
    look.resolve();
    await stopping;
    await pause();
    expect(createBackup).not.toHaveBeenCalled();
    expect(writeSchedule).not.toHaveBeenCalled();
    // Nothing went wrong.
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it('takes back that the day had its backup when it stops just then', async () => {
    const written = deferred<void>();
    vi.mocked(writeSchedule).mockReturnValueOnce(written.promise);
    // At another time than above: a run is tried once.
    const state = { ...due, schedule: { ...due.schedule, time: '00:01' } };
    vi.mocked(readSchedule).mockResolvedValueOnce(state);
    const schedule = startBackupSchedule();
    await vi.waitFor(() => expect(writeSchedule).toHaveBeenCalledTimes(1));
    const stopping = schedule.stop();
    written.resolve();
    await stopping;
    expect(createBackup).not.toHaveBeenCalled();
    expect(vi.mocked(writeSchedule).mock.lastCall?.[1]).toEqual(state);
  });

  it('is not held up without one', async () => {
    await startBackupSchedule().stop();
  });
});

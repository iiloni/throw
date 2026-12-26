import { describe, expect, it } from 'vitest';
import {
  backupDueDate,
  backupFileName,
  backupScheduleSchema,
  DEFAULT_BACKUP_SCHEDULE,
  parseBackupFileName,
} from './backups';

describe('backup file names', () => {
  const createdAt = new Date('2026-10-01T03:04:05.678Z');

  it('carry the time in UTC and the kind, and read back', () => {
    const name = backupFileName('scheduled', createdAt);
    expect(name).toBe('throw-backup-2026-10-01_03-04-05-scheduled.zip');
    expect(parseBackupFileName(name)).toEqual({
      kind: 'scheduled',
      createdAt: new Date('2026-10-01T03:04:05Z'),
    });
  });

  it('tell apart a kind with a hyphen from a copy number', () => {
    expect(parseBackupFileName(backupFileName('pre-restore', createdAt))?.kind).toBe('pre-restore');
    const copy = backupFileName('pre-restore', createdAt, 2);
    expect(copy).toBe('throw-backup-2026-10-01_03-04-05-pre-restore-2.zip');
    expect(parseBackupFileName(copy)?.kind).toBe('pre-restore');
  });

  it('sort by age', () => {
    const names = [
      backupFileName('manual', new Date('2026-10-02T00:00:00Z')),
      backupFileName('update', new Date('2026-09-30T23:59:59Z')),
      backupFileName('scheduled', createdAt),
    ];
    expect([...names].sort()).toEqual([names[1], names[2], names[0]]);
  });

  it('reject other files', () => {
    for (const name of [
      'tasks.zip',
      'throw-backup-2026-10-01_03-04-05-weekly.zip',
      'throw-backup-2026-13-41_03-04-05-manual.zip.part',
      '../throw-backup-2026-10-01_03-04-05-manual.zip',
    ]) {
      expect(parseBackupFileName(name)).toBeNull();
    }
  });
});

describe('backupDueDate', () => {
  const schedule = { ...DEFAULT_BACKUP_SCHEDULE, enabled: true, time: '03:00' };

  it('is due once its time has come, once a day', () => {
    expect(backupDueDate(schedule, null, new Date('2026-10-01T02:59:00Z'))).toBeNull();
    expect(backupDueDate(schedule, null, new Date('2026-10-01T03:00:00Z'))).toBe('2026-10-01');
    expect(backupDueDate(schedule, '2026-10-01', new Date('2026-10-01T03:01:00Z'))).toBeNull();
    expect(backupDueDate(schedule, '2026-10-01', new Date('2026-10-02T03:00:00Z'))).toBe(
      '2026-10-02',
    );
  });

  it('catches up when the server was off at the scheduled time', () => {
    expect(backupDueDate(schedule, '2026-09-30', new Date('2026-10-01T17:30:00Z'))).toBe(
      '2026-10-01',
    );
  });

  it('catches up after midnight on a night the server was off', () => {
    const late = { ...schedule, time: '23:30' };
    expect(backupDueDate(late, '2026-09-29', new Date('2026-10-01T07:00:00Z'))).toBe('2026-09-30');
    expect(backupDueDate(late, '2026-09-30', new Date('2026-10-01T07:01:00Z'))).toBeNull();
    expect(backupDueDate(late, '2026-09-30', new Date('2026-10-01T23:30:00Z'))).toBe('2026-10-01');
    // Over the end of a month and a year.
    expect(backupDueDate(late, '2026-12-30', new Date('2027-01-01T07:00:00Z'))).toBe('2026-12-31');
  });

  it('goes on after a clock that was ahead', () => {
    expect(backupDueDate(schedule, '2030-01-01', new Date('2026-10-01T02:59:00Z'))).toBeNull();
    expect(backupDueDate(schedule, '2030-01-01', new Date('2026-10-01T03:00:00Z'))).toBe(
      '2026-10-01',
    );
  });

  it('follows the schedule’s time zone', () => {
    const jerusalem = { ...schedule, timeZone: 'Asia/Jerusalem' };
    // 03:00 in Jerusalem (UTC+3 in summer) is midnight UTC.
    expect(backupDueDate(jerusalem, null, new Date('2026-07-01T00:00:00Z'))).toBe('2026-07-01');
    expect(backupDueDate(jerusalem, null, new Date('2026-06-30T23:59:00Z'))).toBeNull();
    // Late evening UTC is already the next day there, before that day's backup time.
    expect(backupDueDate(jerusalem, '2026-07-01', new Date('2026-07-01T22:30:00Z'))).toBeNull();
  });

  it('runs once on the days the clocks skip or repeat its time', () => {
    const berlin = { ...schedule, time: '02:30', timeZone: 'Europe/Berlin' };
    // On 2026-03-29 Berlin's clocks go from 02:00 to 03:00; that is at 01:00 UTC.
    expect(backupDueDate(berlin, '2026-03-28', new Date('2026-03-29T00:59:00Z'))).toBeNull();
    expect(backupDueDate(berlin, '2026-03-28', new Date('2026-03-29T01:00:00Z'))).toBe(
      '2026-03-29',
    );
    // On 2026-10-25 they go from 03:00 back to 02:00, also at 01:00 UTC.
    expect(backupDueDate(berlin, '2026-10-24', new Date('2026-10-25T00:30:00Z'))).toBe(
      '2026-10-25',
    );
    for (const later of ['2026-10-25T01:00:00Z', '2026-10-25T01:30:00Z'])
      expect(backupDueDate(berlin, '2026-10-25', new Date(later))).toBeNull();
  });

  it('is never due while off', () => {
    expect(
      backupDueDate({ ...schedule, enabled: false }, null, new Date('2026-10-01T12:00:00Z')),
    ).toBeNull();
  });
});

describe('backupScheduleSchema', () => {
  it('rejects times and zones that do not exist', () => {
    expect(backupScheduleSchema.safeParse(DEFAULT_BACKUP_SCHEDULE).success).toBe(true);
    for (const change of [{ time: '24:00' }, { time: '3:00' }, { timeZone: 'Mars/Olympus' }]) {
      expect(
        backupScheduleSchema.safeParse({ ...DEFAULT_BACKUP_SCHEDULE, ...change }).success,
      ).toBe(false);
    }
  });
});

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BackupSchedule } from '@throw/shared';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';
import { migrationsFolder } from '../db/migrations';
import type { BackupConfig } from './store';

/**
 * Scheduled backups that a stop, a crash or a power cut ends halfway, with the real files. Only
 * Postgres is a stand-in: `dump` is its pg_dump, which a test can hold up for good.
 */
const { config, dump, now, tracked } = vi.hoisted(() => {
  /** What the running server is waiting for, so that a test knows when that is nothing more. */
  const now = { work: new Set<string>(), dumping: false };
  let calls = 0;
  return {
    config: {} as BackupConfig,
    dump: vi.fn<(url: string, file: string) => Promise<void>>(),
    now,
    tracked<T extends object>(module: T): T {
      const track = (name: string, value: unknown) => {
        if (typeof value !== 'function' || /^[A-Z]/.test(name)) return value;
        return (...args: unknown[]) => {
          const result: unknown = value(...args);
          if (!(result instanceof Promise)) return result;
          const { work } = now;
          const call = `${name} ${++calls}`;
          work.add(call);
          return result.finally(() => work.delete(call));
        };
      };
      return Object.fromEntries(
        Object.entries(module).map(([name, value]) => [name, track(name, value)]),
      ) as T;
    },
  };
});
vi.mock('./config', () => ({ backupConfig: config }));
vi.mock('./store', async (actual) => tracked(await actual<typeof import('./store')>()));
vi.mock('./operations', async (actual) => tracked(await actual<typeof import('./operations')>()));
vi.mock('./postgres', () => ({
  databaseInfo: async () => ({
    postgres: '17',
    migrations: 1,
    latestMigration: 1,
    users: 1,
    tasks: 1,
    size: 1,
  }),
  dropLeftScratch: async () => {},
  dumpDatabase: dump,
  latestKnownMigration: async () => 1,
  listedAttachments: async () => [],
}));

const SCHEDULE: BackupSchedule = { enabled: true, time: '03:00', timeZone: 'UTC', keep: 7 };

type Server = typeof import('./service') & {
  worker: ReturnType<typeof import('./service')['startBackupSchedule']>;
};

let logged: MockInstance[];

const at = (path: string) => join(config.backupsDir, path);
const schedule = async () => JSON.parse(await readFile(at('schedule.json'), 'utf8'));
const setSchedule = (state: unknown) => writeFile(at('schedule.json'), JSON.stringify(state));
const archives = async () =>
  (await readdir(config.backupsDir)).filter((name) => name.endsWith('-scheduled.zip')).sort();
const left = () => readdir(at('.tmp')).catch(() => []);
/** Waits until the server has nothing left to do, or only a dump that a test holds up. */
async function settled() {
  const resting = () =>
    [...now.work].every((call) => now.dumping && call.startsWith('createBackup '));
  // One call follows another without a pause, so nothing between two looks means that it is done.
  for (let quiet = 0; quiet < 3; quiet = resting() ? quiet + 1 : 0)
    await new Promise((resolve) => setTimeout(resolve, 1));
}
const clock = (time: string) => vi.setSystemTime(new Date(time));

/** A server of its own, which knows nothing of the one before but what that left on the disk. */
async function start(time?: string): Promise<Server> {
  if (time) clock(time);
  vi.resetModules();
  const service = await import('./service');
  const server = { ...service, worker: service.startBackupSchedule() };
  await settled();
  return server;
}

/** Lets minutes go by, with the look at the schedule that each brings. */
async function minutes(count: number) {
  for (let minute = 0; minute < count; minute++) {
    vi.advanceTimersByTime(60_000);
    await settled();
  }
}

const ends = async (_url: string, file: string) => {
  await writeFile(file, 'dump');
};
/** Writes some of the dump and is never heard of again, as when the server is killed. */
const hangs = async (_url: string, file: string) => {
  await writeFile(file, 'half a dump');
  now.dumping = true;
  await new Promise(() => {});
};
/** Has the next dump wait until the test ends it, well or with an error. */
function holdDump() {
  let go = (_error?: Error) => {};
  const held = new Promise<Error | undefined>((resolve) => {
    go = resolve;
  });
  dump.mockImplementationOnce(async (url, file) => {
    now.dumping = true;
    const error = await held;
    now.dumping = false;
    if (error) throw error;
    await ends(url, file);
  });
  return go;
}

/** Nothing of ours runs any more: its timer is gone, and its backup never goes on. */
function kill() {
  vi.clearAllTimers();
  Object.assign(now, { work: new Set(), dumping: false });
}
/** What `index.ts` does at the signal. The process then ends after 8 seconds, backup or not. */
function stop(server: Server) {
  server.worker.startNoMore();
  void server.worker.stop();
  kill();
}

// The first load of the server's code can take seconds, which no single test has to spare.
beforeAll(() => import('./service'));
beforeEach(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'throw-cut-off-'));
  Object.assign(config, {
    databaseUrl: 'postgres://unused',
    attachmentsDir: join(dir, 'attachments'),
    backupsDir: join(dir, 'backups'),
    migrationsFolder,
    secret: 'a-secret',
    appVersion: null,
  });
  await mkdir(config.backupsDir);
  logged = (['log', 'warn', 'error'] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation(() => {}),
  );
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  dump.mockReset().mockImplementation(ends);
  await setSchedule({ schedule: SCHEDULE, lastRunDate: '2026-10-04', ran: true });
});
afterEach(async () => {
  await settled();
  kill();
  vi.useRealTimers();
  for (const log of logged) log.mockRestore();
  await chmod(config.backupsDir, 0o700);
  await rm(join(config.backupsDir, '..'), { recursive: true, force: true });
});

describe('a scheduled backup that was cut off', () => {
  it.each([
    ['a stop', stop],
    ['a kill', kill],
  ])('is made at the next start, once, after %s', async (_what, end) => {
    dump.mockImplementationOnce(hangs);
    const server = await start('2026-10-05T03:00:00Z');
    expect(dump).toHaveBeenCalledTimes(1);
    end(server);
    expect(await archives()).toEqual([]);

    await start('2026-10-05T03:05:00Z');
    expect(await archives()).toEqual(['throw-backup-2026-10-05_03-05-00-scheduled.zip']);
    await minutes(3);
    kill();
    await start('2026-10-05T09:00:00Z');
    expect(dump).toHaveBeenCalledTimes(2);
    expect(await schedule()).toEqual({ schedule: SCHEDULE, lastRunDate: '2026-10-05', ran: true });

    // The next day is like any other.
    kill();
    await start('2026-10-06T03:00:00Z');
    expect(await archives()).toHaveLength(2);
  });

  it('is made when the stop also took Postgres away, over which it failed', async () => {
    const fail = holdDump();
    const server = await start('2026-10-05T03:00:00Z');
    server.worker.startNoMore();
    fail(new Error('terminating connection due to administrator command'));
    await server.worker.stop();
    kill();
    await start('2026-10-05T03:05:00Z');
    expect(await archives()).toHaveLength(1);
  });

  it('is tried once more at most, and then waits for the next day', async () => {
    dump.mockImplementation(hangs);
    for (const time of ['03:00', '03:01', '03:02', '03:03', '12:00']) {
      await start(`2026-10-05T${time}:00Z`);
      await minutes(2);
      kill();
    }
    expect(dump).toHaveBeenCalledTimes(2);
    for (const time of ['02:59', '03:00', '03:01', '03:02']) {
      await start(`2026-10-06T${time}:00Z`);
      kill();
    }
    expect(dump).toHaveBeenCalledTimes(4);
  });

  it('has its second try on record before that begins', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    kill();
    let before: unknown;
    dump.mockImplementationOnce(async (url, file) => {
      before = await schedule();
      await hangs(url, file);
    });
    await start('2026-10-05T03:05:00Z');
    expect(before).toEqual({ schedule: SCHEDULE, lastRunDate: '2026-10-05', ran: true });
  });

  it('is not tried again after it failed, also not at the next start', async () => {
    dump.mockRejectedValue(new Error('pg_dump failed'));
    await start('2026-10-05T03:00:00Z');
    await minutes(3);
    kill();
    await start('2026-10-05T03:10:00Z');
    await minutes(3);
    expect(dump).toHaveBeenCalledTimes(1);
  });

  it('is not tried again when that fails either', async () => {
    dump.mockImplementationOnce(hangs).mockRejectedValue(new Error('pg_dump failed'));
    for (const time of ['03:00', '03:05', '03:10']) {
      await start(`2026-10-05T${time}:00Z`);
      await minutes(2);
      kill();
    }
    expect(dump).toHaveBeenCalledTimes(2);
  });

  it('is left alone while that cannot be put on record', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    expect(dump).toHaveBeenCalledTimes(1);
    kill();
    // The work directory can still be written to, so only the record is in the way.
    await chmod(config.backupsDir, 0o500);
    await start('2026-10-05T03:05:00Z');
    await minutes(3);
    kill();
    await start('2026-10-05T03:10:00Z');
    await minutes(3);
    expect(dump).toHaveBeenCalledTimes(1);
    kill();
    await chmod(config.backupsDir, 0o700);
    await start('2026-10-05T04:00:00Z');
    expect(await archives()).toHaveLength(1);
  });

  it('does not begin a second try that cannot be put on record, and says so once', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    kill();
    // The next start was ended too, before it began its try.
    clock('2026-10-05T03:05:00Z');
    vi.resetModules();
    const service = await import('./service');
    service.startBackupSchedule().startNoMore();
    await settled();
    kill();
    expect(await schedule()).toMatchObject({ lastRunDate: '2026-10-04', cutOff: '2026-10-05' });

    await chmod(config.backupsDir, 0o500);
    const server = await start('2026-10-05T03:10:00Z');
    const { lastBackup } = await server.backupOverview();
    expect(lastBackup?.error).toBeTruthy();
    await minutes(3);
    expect((await server.backupOverview()).lastBackup).toEqual(lastBackup);
    expect(dump).toHaveBeenCalledTimes(1);
    kill();
    await chmod(config.backupsDir, 0o700);
    await start('2026-10-05T04:00:00Z');
    expect(await archives()).toHaveLength(1);
  });

  it('gives way to the next day’s when that is due by the next start', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    kill();
    await start('2026-10-06T08:00:00Z');
    await minutes(3);
    expect(await archives()).toEqual(['throw-backup-2026-10-06_08-00-00-scheduled.zip']);
    expect((await schedule()).lastRunDate).toBe('2026-10-06');
  });

  it('is made after midnight, and the next one at its own time', async () => {
    // As on a server whose schedule has never run.
    await setSchedule({ schedule: SCHEDULE, lastRunDate: null, ran: false });
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T23:59:00Z');
    kill();
    await start('2026-10-06T00:01:00Z');
    expect(await archives()).toHaveLength(1);
    clock('2026-10-06T02:59:00Z');
    await minutes(1);
    expect(await archives()).toHaveLength(2);
  });

  it('counts as made when only the record of that is missing', async () => {
    /** Makes a backup, and puts the record back as it was until the archive was in place. */
    async function killedAfterTheArchive(time: string) {
      let record: unknown;
      dump.mockImplementationOnce(async (url, file) => {
        record = await schedule();
        await ends(url, file);
      });
      await start(time);
      kill();
      await setSchedule(record);
    }
    await killedAfterTheArchive('2026-10-05T03:00:00Z');
    expect(await archives()).toHaveLength(1);
    await start('2026-10-05T03:05:00Z');
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(1);
    expect(await schedule()).toEqual({ schedule: SCHEDULE, lastRunDate: '2026-10-05', ran: true });

    // But not when a power cut left the archive without all of its data.
    kill();
    await killedAfterTheArchive('2026-10-06T03:00:00Z');
    await writeFile(at((await archives()).at(-1)!), '');
    await start('2026-10-06T03:05:00Z');
    expect(dump).toHaveBeenCalledTimes(3);
  });

  it('waits for a backup that an admin starts first', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    kill();
    const finish = holdDump();
    clock('2026-10-05T03:05:00Z');
    vi.resetModules();
    const service = await import('./service');
    const manual = service.runBackup('manual');
    service.startBackupSchedule();
    await settled();
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(2);
    expect(await archives()).toEqual([]);
    finish();
    await manual;
    await minutes(1);
    expect(await archives()).toHaveLength(1);
  });

  it('leaves nothing in the way of the second try, and other work alone', async () => {
    dump.mockImplementationOnce(hangs);
    await start('2026-10-05T03:00:00Z');
    kill();
    const [half] = await left();
    expect(half).toBeDefined();
    // Such as a backup that someone makes on the command line.
    await mkdir(at('.tmp/another'));
    let during: string[] = [];
    dump.mockImplementationOnce(async (url, file) => {
      during = await readdir(join(file, '..'));
      expect(await left()).toHaveLength(2);
      await ends(url, file);
    });
    await start('2026-10-05T03:00:30Z');
    expect(during).toEqual([]);
    expect(await archives()).toHaveLength(1);
    expect(await left()).toEqual(['another']);
  });
});

describe('what an admin saves about a backup that was cut off', () => {
  /** Saved while the backup ran, or at the next start, whichever comes first. */
  async function cutOffWith(...changes: Partial<BackupSchedule>[]) {
    dump.mockImplementationOnce(hangs);
    const server = await start('2026-10-05T03:00:00Z');
    for (const change of changes)
      await server.saveSchedule({ ...(await schedule()).schedule, ...change });
    kill();
    return start('2026-10-05T03:05:00Z');
  }

  it('makes none once the schedule is off, and the next one in time once it is on again', async () => {
    const server = await cutOffWith({ enabled: false });
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(1);
    await server.saveSchedule(SCHEDULE);
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(1);
    clock('2026-10-06T02:59:30Z');
    await minutes(1);
    expect(await archives()).toHaveLength(1);
  });

  it.each<[string, Partial<BackupSchedule>[]]>([
    ['at once', [{ time: '23:30' }]],
    ['in two steps', [{ time: '02:00' }, { time: '23:30' }]],
  ])('makes it at the new time when that is moved to tonight %s', async (_what, changes) => {
    await cutOffWith(...changes);
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(1);
    dump.mockImplementation(hangs);
    clock('2026-10-05T23:29:30Z');
    await minutes(1);
    expect(dump).toHaveBeenCalledTimes(2);
    // That was the second try.
    kill();
    await start('2026-10-05T23:40:00Z');
    expect(dump).toHaveBeenCalledTimes(2);
  });

  it('makes it tomorrow when it is moved to a time that has passed', async () => {
    await cutOffWith({ time: '02:00' });
    await minutes(2);
    expect(dump).toHaveBeenCalledTimes(1);
    clock('2026-10-06T01:59:30Z');
    await minutes(1);
    expect(dump).toHaveBeenCalledTimes(2);
  });

  it('makes one that day when its time is moved and it is not cut off', async () => {
    const finish = holdDump();
    const server = await start('2026-10-05T03:00:00Z');
    await server.saveSchedule({ ...SCHEDULE, time: '23:30' });
    finish();
    await settled();
    kill();
    await start('2026-10-05T23:30:00Z');
    expect(await archives()).toHaveLength(1);
  });

  it('keeps as many as it says by then', async () => {
    for (const day of ['01', '02', '03', '04'])
      await writeFile(at(`throw-backup-2026-10-${day}_03-00-00-scheduled.zip`), 'x');
    await cutOffWith({ keep: 2 });
    expect(await archives()).toEqual([
      'throw-backup-2026-10-04_03-00-00-scheduled.zip',
      'throw-backup-2026-10-05_03-05-00-scheduled.zip',
    ]);
  });
});

import type { BackupOverview, BackupSchedule } from '@throw/shared';
import { backupDay, backupDueDate, latestBackupDay } from '@throw/shared';
import { eq } from 'drizzle-orm';
import postgres from 'postgres';
import type { AuthSession } from '../auth';
import { db } from '../db/client';
import * as schema from '../db/schema';
import { env } from '../env';
import { backupConfig } from './config';
import { BackupError } from './errors';
import { createBackup, restoreBackup } from './operations';
import { dropLeftScratch } from './postgres';
import {
  backupPath,
  clearStaleWork,
  describeBackup,
  destinationStatus,
  listBackups,
  pruneAfterBackup,
  readSchedule,
  type ScheduleState,
  writeSchedule,
} from './store';

/**
 * The running server's backups: one backup or restore at a time, what the last ones came
 * to, and the daily schedule. The work itself is in `operations.ts`, which the CLI shares.
 */
let running: BackupOverview['running'] = null;
let onEnd = () => {};
let lastBackup: BackupOverview['lastBackup'] = null;
let lastRestore: BackupOverview['lastRestore'] = null;

/** While true the API turns requests away (see `app.ts`): a restore replaces every table. */
export const isRestoring = () => running?.kind === 'restore';
export const isBusy = () => running !== null;

// A restore replaces the whole database, including the recipients of a pending push.
const liveOperations = new Set<Promise<unknown>>();

export async function withLiveDatabase<T>(action: () => Promise<T>) {
  if (isRestoring()) return;
  const operation = action();
  liveOperations.add(operation);
  try {
    return await operation;
  } finally {
    liveOperations.delete(operation);
  }
}

/**
 * Postgres can take a minute to let go of a restore that was cut off, and until then its copy of the
 * data counts as in use. So the server looks for one in the first minutes after a start, and after
 * each restore of its own, whose connection may have been lost before it could clear up.
 */
const LOOKS = 5;
let looksLeft = 0;
let looking: Promise<void> | null = null;

/**
 * An answer from Postgres, other than that it is stopping, starting or full, or from a pooler such as
 * PgBouncer that it is out of reach.
 */
const isRefusal = (error: unknown) =>
  error instanceof postgres.PostgresError && !/^(08|53|57)/.test(error.code);

function lookForLeftScratch() {
  if (running || looking || looksLeft === 0) return;
  looksLeft -= 1;
  looking = dropLeftScratch(backupConfig.databaseUrl)
    .catch((error: unknown) => {
      // Postgres may be away for longer, as after a full disk. What it refuses, it will again.
      if (!isRefusal(error)) looksLeft += 1;
      console.error('Could not remove what an interrupted restore left', error);
    })
    .finally(() => {
      looking = null;
    });
}

export const BUSY = 'A backup or restore is already running.';

function begin(kind: 'backup' | 'restore') {
  if (running) throw new BackupError(BUSY);
  running = { kind, startedAt: new Date().toISOString() };
}

function end() {
  running = null;
  onEnd();
}

const reason = (error: unknown) =>
  error instanceof BackupError ? error.message : 'It failed unexpectedly. See the server log.';

/** Ends a scheduled backup that is not to begin after all. Nothing failed. */
const NOT_BEGUN = new BackupError('The scheduled backup did not begin.');

/**
 * Claims the server before its first await, so a caller can tell at once that it started.
 * `first` runs once the server is claimed, and says how many of the kind to keep.
 */
export async function runBackup(kind: 'manual' | 'scheduled', first?: () => Promise<number>) {
  begin('backup');
  try {
    await looking;
    const keep = await first?.();
    const name = await createBackup(backupConfig, {
      kind,
      includeAttachments: env.BACKUP_ATTACHMENTS,
    });
    if (kind === 'scheduled') await noteEnd();
    if (keep) {
      // An admin can have raised it while the backup was made. A lower one waits for the next
      // backup: a file that cannot be read gives the default, which must not remove any.
      const { schedule } = await readSchedule(backupConfig.backupsDir);
      await pruneAfterBackup(backupConfig, name, Math.max(keep, schedule.keep));
    }
    lastBackup = { finishedAt: new Date().toISOString(), name, error: null };
    return name;
  } catch (error) {
    if (error === NOT_BEGUN) throw error;
    // A stop can take Postgres away from it as well, which cuts it off like the stop itself.
    if (kind === 'scheduled' && !ending) await noteEnd();
    if (!(error instanceof BackupError)) console.error('Backup failed', error);
    lastBackup = { finishedAt: new Date().toISOString(), name: null, error: reason(error) };
    throw error;
  } finally {
    end();
  }
}

/**
 * Restores a backup in the background and records how it went. The session that asked is
 * put back afterwards when its user is in the restored data, so the admin is not signed out
 * by a backup older than their sign-in.
 */
export async function runRestore(name: string, session: AuthSession['session'] | null) {
  begin('restore');
  try {
    await looking;
    await Promise.allSettled(liveOperations);
    const outcome = await restoreBackup(backupConfig, backupPath(backupConfig.backupsDir, name));
    // The data is in: failing to sign the admin in again does not make that a failure.
    if (session)
      await keepSession(session).catch((error: unknown) =>
        console.error('Could not keep the session after the restore', error),
      );
    lastRestore = {
      finishedAt: new Date().toISOString(),
      name,
      error: null,
      safetyBackup: outcome.safetyBackup,
      missingAttachments: outcome.missingAttachments,
    };
  } catch (error) {
    if (!(error instanceof BackupError)) console.error('Restore failed', error);
    lastRestore = {
      finishedAt: new Date().toISOString(),
      name,
      error: reason(error),
      safetyBackup: null,
      missingAttachments: 0,
    };
  } finally {
    looksLeft = LOOKS;
    end();
  }
}

async function keepSession(session: AuthSession['session']) {
  const [owner] = await db
    .select({ id: schema.user.id })
    .from(schema.user)
    .where(eq(schema.user.id, session.userId));
  if (owner) await db.insert(schema.session).values(session).onConflictDoNothing();
}

export async function backupOverview(): Promise<BackupOverview> {
  // Taken before the disk is read: work that finishes meanwhile is then still running here,
  // and work said to be done has its files in the listing, never a finished backup missing.
  const status = { running, lastBackup, lastRestore };
  return {
    backups: await listBackups(backupConfig),
    destination: await destinationStatus(backupConfig),
    schedule: (await readSchedule(backupConfig.backupsDir)).schedule,
    ...status,
  };
}

/** A backup that exists and that this server can restore. */
export async function restorableBackup(name: string) {
  const item = await describeBackup(backupConfig, name);
  if (item.problem) throw new BackupError(item.problem);
  return item;
}

let scheduleFree: Promise<unknown> = Promise.resolve();

/**
 * Runs what changes `schedule.json`, one at a time and from what the file holds by then: an admin
 * can save the schedule while a scheduled backup notes its day.
 */
function changeSchedule<T>(change: (state: ScheduleState) => Promise<T>) {
  const changed = scheduleFree.then(async () =>
    change(await readSchedule(backupConfig.backupsDir)),
  );
  scheduleFree = changed.catch(() => {});
  return changed;
}

export const saveSchedule = (schedule: BackupSchedule, now = new Date()) =>
  changeSchedule((previous) =>
    writeSchedule(backupConfig.backupsDir, withSchedule(previous, schedule, now)),
  );

function withSchedule(previous: ScheduleState, schedule: BackupSchedule, now: Date): ScheduleState {
  const before = previous.schedule;
  const moved =
    (schedule.enabled && !before.enabled) ||
    schedule.time !== before.time ||
    schedule.timeZone !== before.timeZone;
  // Turning the schedule on, or moving its time, starts it the next time that time comes rather
  // than at once. Any other change leaves a backup that is still due due.
  const latest = latestBackupDay(schedule, now);
  // Today's has run already when its time moves to later today.
  const ranToday = previous.ran && previous.lastRunDate === backupDay(schedule, now).date;
  if (!moved) return { ...previous, schedule };
  if (!ranToday)
    return { ...previous, schedule, lastRunDate: latest, ran: false, unfinished: undefined };
  // One that is under way is today's, unless it is cut off: then the new time counts for it too.
  const unfinished = previous.unfinished && { ...previous.unfinished, lastRunDate: latest };
  return { ...previous, schedule, unfinished };
}

/** Set once the server stops: a backup started then would be cut off. */
let ending = false;
/** The run last tried, for when a directory that cannot be written to cannot keep it either. */
let attempted = '';

/** The run that is due at `now`, or null. */
function dueRun({ schedule, lastRunDate }: ScheduleState, now: Date) {
  const date = backupDueDate(schedule, lastRunDate, now);
  return date && { date, id: `${date} ${schedule.time} ${schedule.timeZone}` };
}

const dayBefore = (date: string) =>
  new Date(Date.parse(date) - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Notes that the day has its backup, and says how many to keep. It has waited for a look at what a
 * restore left, so the server may be stopping by now, or an admin may have moved the schedule or
 * turned it off. Then there is no backup, and the file is left as it was for the next one.
 */
const noteRun = (now: Date) =>
  changeSchedule(async (state) => {
    const run = dueRun(state, now);
    const write = (next: ScheduleState) => writeSchedule(backupConfig.backupsDir, next);
    // What is wrong with the directory is for the backup itself to say.
    const note = (next: ScheduleState) => write(next).catch(() => {});
    if (!ending && run) {
      attempted = run.id;
      const noted = { schedule: state.schedule, lastRunDate: run.date, ran: true };
      // The second try of a day. It does not begin without a note, or each start could make another.
      if (run.date === state.cutOff) await write(noted);
      else {
        const unfinished = { since: now.toISOString(), lastRunDate: dayBefore(run.date) };
        await note({ ...noted, unfinished });
      }
      if (!ending) return state.schedule.keep;
      // Nobody has changed the file since: that waits for its turn.
      await note(state);
    }
    attempted = '';
    throw NOT_BEGUN;
  });

/**
 * Notes that the backup under way is over, whether it was made or failed. If that cannot be written,
 * the next start takes it for one that was cut off, unless it finds the archive.
 */
const noteEnd = () =>
  changeSchedule(async ({ unfinished, ...state }) => {
    if (unfinished) await writeSchedule(backupConfig.backupsDir, state);
  }).catch(() => {});

/**
 * Makes a scheduled backup due again that was under way when the last server here ended. Runs before
 * this one makes any. Where it cannot be written down, the day stays as it is, without its backup.
 */
const takeBackCutOff = () =>
  changeSchedule(async ({ unfinished, ...state }) => {
    if (!unfinished) return;
    // Its archive may have been in place already. One that a power cut left damaged does not count.
    const made = (await listBackups(backupConfig)).some(
      ({ kind, problem, createdAt }) =>
        kind === 'scheduled' && problem === null && createdAt >= unfinished.since,
    );
    if (!made) console.warn('The last scheduled backup was cut off before it was done.');
    await writeSchedule(
      backupConfig.backupsDir,
      made
        ? state
        : {
            ...state,
            lastRunDate: unfinished.lastRunDate,
            ran: false,
            cutOff: state.lastRunDate,
          },
    );
  }).catch((error: unknown) =>
    console.error('Could not note that the last scheduled backup was cut off', error),
  );

/** `at` stands in for the clock, which can pass midnight while the backup waits. */
export async function runDueBackup(at?: Date) {
  const run = dueRun(await readSchedule(backupConfig.backupsDir), at ?? new Date());
  if (ending || !run || run.id === attempted || isBusy()) return;
  attempted = run.id;
  try {
    // Noted first, so a backup that fails is reported once rather than retried each minute,
    // and only once the server is claimed, so a manual backup cannot take the day's turn.
    const name = await runBackup('scheduled', () => noteRun(at ?? new Date()));
    console.log(`Scheduled backup saved as ${name}`);
  } catch (error) {
    if (error !== NOT_BEGUN) throw error;
  }
}

/** Checks the schedule each minute. A missed day is caught up when the server next runs. */
export function startBackupSchedule() {
  const ready = takeBackCutOff();
  const tick = () => {
    // A restore killed by a restart left its copy of the data only just before this start.
    if (!isBusy()) clearStaleWork(backupConfig.backupsDir).catch(() => {});
    lookForLeftScratch();
    return ready
      .then(() => runDueBackup())
      .catch((error: unknown) => console.error('Scheduled backup failed', error));
  };
  looksLeft = LOOKS;
  ending = false;
  const timer = setInterval(tick, 60_000).unref();
  void tick();
  const startNoMore = () => {
    ending = true;
    clearInterval(timer);
  };
  return {
    /** For while the last requests are answered, which can still start one by hand. */
    startNoMore,
    /**
     * Waits for a backup or restore under way too. One that takes longer than the server has left
     * is cut off, which leaves the data as docs/backups.md says.
     */
    async stop() {
      startNoMore();
      if (running) await new Promise<void>((resolve) => (onEnd = resolve));
    },
  };
}

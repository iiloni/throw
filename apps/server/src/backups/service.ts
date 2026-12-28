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

/**
 * Claims the server before its first await, so a caller can tell at once that it started.
 * `first` runs once the server is claimed.
 */
export async function runBackup(
  kind: 'manual' | 'scheduled',
  keep?: number,
  first?: () => Promise<void>,
) {
  begin('backup');
  try {
    await looking;
    await first?.();
    const name = await createBackup(backupConfig, {
      kind,
      includeAttachments: env.BACKUP_ATTACHMENTS,
    });
    if (keep) await pruneAfterBackup(backupConfig, name, keep);
    lastBackup = { finishedAt: new Date().toISOString(), name, error: null };
    return name;
  } catch (error) {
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

export async function saveSchedule(schedule: BackupSchedule, now = new Date()) {
  const previous = await readSchedule(backupConfig.backupsDir);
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
  const state = moved && !ranToday ? { lastRunDate: latest, ran: false } : previous;
  await writeSchedule(backupConfig.backupsDir, { ...state, schedule });
}

/** Set once the server stops: a backup started then would be cut off, and its day lost. */
let ending = false;
const NOT_BEGUN = new BackupError('The server stopped before the backup began.');
/** The run last tried, for when a directory that cannot be written to cannot keep it either. */
let attempted = '';

export async function runDueBackup(now = new Date()) {
  const state = await readSchedule(backupConfig.backupsDir);
  const due = backupDueDate(state.schedule, state.lastRunDate, now);
  const { time, timeZone, keep } = state.schedule;
  const run = `${due} ${time} ${timeZone}`;
  if (ending || !due || run === attempted || isBusy()) return;
  attempted = run;
  // Recorded first, so a backup that fails is reported once rather than retried each minute,
  // and only once the server is claimed, so a manual backup cannot take the day's turn.
  const name = await runBackup('scheduled', keep, async () => {
    // What is wrong with the directory is for the backup itself to say.
    const note = (next: ScheduleState) =>
      writeSchedule(backupConfig.backupsDir, next).catch(() => {});
    // It can have waited until now for a look at what a restore left.
    if (ending) throw NOT_BEGUN;
    await note({ ...state, lastRunDate: due, ran: true });
    if (!ending) return;
    await note(state);
    throw NOT_BEGUN;
  });
  console.log(`Scheduled backup saved as ${name}`);
}

/** Checks the schedule each minute. A missed day is caught up when the server next runs. */
export function startBackupSchedule() {
  const tick = () => {
    // A restore killed by a restart left its copy of the data only just before this start.
    if (!isBusy()) clearStaleWork(backupConfig.backupsDir).catch(() => {});
    lookForLeftScratch();
    return runDueBackup().catch((error: unknown) => {
      // The next start makes it.
      if (error !== NOT_BEGUN) console.error('Scheduled backup failed', error);
    });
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

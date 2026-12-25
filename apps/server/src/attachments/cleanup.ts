import { isBusy, withLiveDatabase } from '../backups/service';
import { env } from '../env';
import { deleteExpired, storageProblem, storedIds } from './storage';
import { deleteAbandoned, setAsideUnused, unusedIds } from './writes';

/** A phone can be offline for a while between announcing a file and sending it. */
const ABANDONED_DAYS = 30;
const SWEEP_MS = 60 * 60 * 1000;

/**
 * Sets aside the files of attachments that are gone (removed, or purged with their task,
 * comment, project or workspace), and deletes what was set aside long enough ago.
 *
 * The directory is listed before the database is asked. A file is only ever put in place for a
 * row that is already there, so one with no row by then has lost it.
 */
export async function sweepAttachments() {
  if (isBusy()) return;
  // Not while a restore puts files back ahead of the rows that name them.
  await withLiveDatabase(async () => {
    await deleteAbandoned(ABANDONED_DAYS);
    if (await storageProblem()) return;
    for (const id of await unusedIds(await storedIds())) await setAsideUnused(id);
    await deleteExpired();
  });
}

/** Sweeps at startup and then hourly. Says so once when the server cannot keep files. */
export function startAttachmentCleanup() {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= sweepAttachments()
      .catch((error: unknown) => console.error('Could not clean up attachments', error))
      .finally(() => {
        running = undefined;
      });
  };
  storageProblem().then((problem) => {
    if (problem) console.warn(`Attachments are turned off. ${problem}`);
  });
  const timer = env.NODE_ENV === 'test' ? undefined : setInterval(tick, SWEEP_MS).unref();
  if (timer) tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

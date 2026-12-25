import type { Sql } from 'postgres';

/** Long enough for the WAL sender to have gone to sleep, short enough that nobody notices. */
export const WAL_NUDGE_MS = 250;

const code = (error: unknown) =>
  error instanceof Error && 'code' in error ? String(error.code) : '';

/**
 * Checks shortly after each transaction that Postgres is sending it to Electric, and wakes it
 * with an empty commit if not.
 *
 * Postgres 16 and later can miss the wakeup for a commit that lands just as its WAL sender, the
 * process that feeds Electric, goes to sleep. On a quiet server nothing wakes it again for up to
 * 20 seconds. Until then no shape gets the change, and a client's outbox holds everything queued
 * behind it (THR-333). Any later commit wakes it, and it then sends what it missed.
 *
 * Fixed upstream in postgres/postgres@212624da5b. Remove this once every supported Postgres is a
 * release that has it; 17.12 and 18.7 do not.
 */
export function nudgeWalAfterCommits(client: Sql, delay = WAL_NUDGE_MS) {
  const begin = client.begin.bind(client) as (...args: unknown[]) => Promise<unknown>;
  let timer: NodeJS.Timeout | undefined;
  let again = false;
  let warned = false;

  async function nudge() {
    timer = undefined;
    if (again) schedule();
    try {
      // The message goes to the WAL and to no table, so Electric has nothing to stream for it.
      // `sent_lsn` is null when Electric connects as a role this one may not inspect.
      await client`
        SELECT pg_logical_emit_message(true, 'throw_nudge', '')
        WHERE EXISTS (
          SELECT FROM pg_stat_replication sender JOIN pg_stat_activity USING (pid)
          WHERE datname = current_database()
            AND (sent_lsn IS NULL OR sent_lsn < pg_current_wal_flush_lsn())
        )`;
    } catch (error) {
      // The pool closes at shutdown, and connections drop when Postgres restarts.
      if (warned || code(error).startsWith('CONNECTION_')) return;
      warned = true;
      console.error('Could not check that Postgres is sending changes to Electric.', error);
    }
  }

  function schedule() {
    again = false;
    timer = setTimeout(nudge, delay).unref();
  }

  client.begin = (async (...args: unknown[]) => {
    const result = await begin(...args);
    // Never put off a check that is due: a transaction that only read wakes nobody. One more
    // follows it, for a commit too recent for that check to help.
    if (timer) again = true;
    else schedule();
    return result;
  }) as typeof client.begin;
}

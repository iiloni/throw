/**
 * How long a backup or restore waits for a table that something else has locked. A session that
 * holds one for good must fail it, not hang it: one runs as the server starts.
 */
export const LOCK_TIMEOUT_MS = 60_000;

/** How long a new connection may take to answer: as long as it may take to connect. */
export const ANSWER_TIMEOUT_MS = 30_000;

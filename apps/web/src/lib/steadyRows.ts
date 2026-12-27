import { useEffect, useReducer, useRef } from 'react';

/**
 * How long rows stay on screen after their collection empties. Long enough for a re-fetched
 * snapshot to arrive on a slow connection.
 */
export const RESET_HOLD_MS = 5000;

/** How soon after a write of this device's own an emptied collection counts as that write. */
export const LOCAL_WRITE_MS = 1000;

export type Steady<T> = { rows: T[]; emptySince: number | null };

let localWriteAt = Number.NEGATIVE_INFINITY;

/**
 * Called for each write made on this device. A purge that removes a collection's last rows
 * empties it on purpose, and those rows should leave at once.
 */
export function noteLocalWrite(now = performance.now()) {
  localWriteAt = now;
}

/**
 * Reconnecting after a reload can make Electric fetch a shape again from scratch, and the
 * collection then commits its emptying a moment before the rows come back. Projects always
 * have statuses, and tasks and projects leave only when purged, so rows that vanish all at
 * once are almost always such a reset: what was shown stays until the rows return, or for
 * `RESET_HOLD_MS` if they never do.
 */
export function steadyRows<T>(
  last: Steady<T>,
  rows: T[],
  now: number,
  wroteAt = localWriteAt,
): Steady<T> {
  if (rows.length > 0 || last.rows.length === 0) return { rows, emptySince: null };
  // Emptied by this device's own write, such as purging the last project: not a reset.
  if (last.emptySince === null && now - wroteAt < LOCAL_WRITE_MS) return { rows, emptySince: null };
  const emptySince = last.emptySince ?? now;
  return now - emptySince < RESET_HOLD_MS
    ? { rows: last.rows, emptySince }
    : { rows, emptySince: null };
}

/**
 * Keeps the last array while it holds the very same rows. A live query makes a new one each time its
 * collection changes state, as when it has loaded or caught up. On a start each of some twenty does so a
 * few times, and what is made of its rows, every card of a board included, was drawn again each time.
 */
export function useSameRows<T>(rows: T[]): T[] {
  const last = useRef(rows);
  const { current } = last;
  if (rows.length !== current.length || rows.some((row, index) => row !== current[index]))
    last.current = rows;
  return last.current;
}

/**
 * `steadyRows` for a live query's result. A query for one thing (a task's comments) passes
 * what it is for as `key`: rows of another task are never held for this one.
 */
export function useSteadyRows<T>(next: T[], key?: string): T[] {
  const rows = useSameRows(next);
  const last = useRef<Steady<T> & { key?: string }>({ rows, emptySince: null, key });
  const [, recheck] = useReducer((count: number) => count + 1, 0);
  const held = last.current.key === key ? last.current : { rows, emptySince: null };
  last.current = { ...steadyRows(held, rows, performance.now()), key };
  const { emptySince } = last.current;
  useEffect(() => {
    if (emptySince === null) return;
    const timer = setTimeout(recheck, RESET_HOLD_MS - (performance.now() - emptySince) + 10);
    return () => clearTimeout(timer);
  }, [emptySince]);
  return last.current.rows;
}

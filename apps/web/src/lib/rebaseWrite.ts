import type { PendingMutation } from '@tanstack/db';
import type { TaskField } from '@throw/shared';

type Row = Record<string, unknown>;
type Update = Pick<PendingMutation, 'type' | 'globalKey' | 'original' | 'modified' | 'changes'>;

const SCHEDULE = ['startsAt', 'timeZone', 'recurrence', 'nextAt', 'snoozedUntil', 'lastFiredAt'];
/** The fields a change to one field settles as well, also when they already had the right value. */
const SETTLES: Record<string, readonly string[]> = {
  statusId: ['closedAt'],
  // A reminder is set whole. Only a snooze leaves its schedule as it was.
  startsAt: SCHEDULE,
  timeZone: SCHEDULE,
  recurrence: SCHEDULE,
};
/** Whether a change to a reminder sets it anew. One that only snoozes it leaves its schedule. */
export const setsSchedule = (changes: object) =>
  ['startsAt', 'timeZone', 'recurrence'].some((field) => field in changes);

/** What a task's position was computed for. The server ignores it anywhere else (ADR 0005). */
const LANE = ['statusId', 'priority', 'parentId'];

const settledBy = (changes: object) =>
  Object.keys(changes).flatMap((field) => [field, ...(SETTLES[field] ?? [])]);

/**
 * Gives an update the values that `row` has for the fields it did not change itself. It shows, and
 * for a reminder is sent, as the whole row its page had.
 */
function setUnder(mutation: Update, row: Row) {
  const own = new Set(settledBy(mutation.changes));
  const under = Object.fromEntries(Object.entries(row).filter(([field]) => !own.has(field)));
  const before = mutation.original as Row;
  const after = mutation.modified as Row;
  if (
    'position' in mutation.changes &&
    LANE.some((field) => field in under && under[field] !== after[field])
  ) {
    const { position: _elsewhere, ...changes } = mutation.changes as Row;
    mutation.changes = changes;
    under.position = 'position' in row ? row.position : before.position;
  }
  mutation.original = { ...before, ...under };
  mutation.modified = { ...after, ...under };
}

/**
 * Puts an update on top of the values that `row` has, once an earlier change is gone that had given
 * it others. In its own fields it then replaces what that change `replaced`, not what `row` has: another
 * device may have changed those since, which the server is to notice (ADR 0005).
 */
export function rebaseOn(mutation: Update, row: Row, replaced: Row) {
  setUnder(mutation, { ...row });
  const own = Object.keys(mutation.changes).filter((field) => field in row && field in replaced);
  mutation.original = {
    ...(mutation.original as Row),
    ...row,
    ...Object.fromEntries(own.map((field) => [field, replaced[field]])),
  };
}

/**
 * Puts a write that goes after `older` ones, but was made before this page knew of them, on top of
 * what they leave: it keeps the fields they changed and it did not, and replaces their value in
 * those both did. The server compares what a task edit replaces with what it holds (ADR 0005), so
 * once it has the older edit it would refuse the newer one. `changed` names the fields that such
 * writes have changed: the next one to change a field replaces what the one before it left.
 */
export function rebaseWrite(
  mutations: readonly Update[],
  older: readonly Update[],
  changed: Set<string>,
) {
  for (const mutation of mutations) {
    if (mutation.type !== 'update') continue;
    const name = (field: string) => `${mutation.globalKey} ${field}`;
    const original = { ...(mutation.original as Row) };
    const left: Row = {};
    for (const write of older) {
      if (write.type !== 'update' || write.globalKey !== mutation.globalKey) continue;
      const before = write.original as Row;
      const changes = { ...(write.changes as Row) };
      // In another column, whatever position this page has since given it means nothing.
      if (LANE.some((field) => field in changes))
        changes.position = (write.modified as Row).position;
      for (const [field, value] of Object.entries(changes)) {
        if (changed.has(name(field))) continue;
        left[field] = value;
        // Unless this page replaced something else, such as its own edit from earlier.
        if (field in mutation.changes && before[field] === original[field]) original[field] = value;
      }
    }
    mutation.original = original;
    setUnder(mutation, left);
    for (const field of settledBy(mutation.changes)) changed.add(name(field));
  }
}

/** The task's columns behind each field the server can refuse, where they differ. */
const COLUMNS: Partial<Record<TaskField, readonly string[]>> = {
  description: ['description', 'descriptionVersion'],
  // The server also ignores a position in a column that the task did not reach.
  statusId: ['statusId', 'closedAt', 'position'],
  priority: ['priority', 'position'],
  parentId: ['parentId', 'position'],
  trashed: ['deletedAt'],
};

export const refusedColumns = (fields: readonly TaskField[]) =>
  fields.flatMap((field) => COLUMNS[field] ?? [field]);

/**
 * Takes what the server refused of an update out of the `later` ones to its row, which were made
 * on top of it, and returns those it changed. They get what the server has as far as this page
 * knows (`synced`), except in the fields that they changed too.
 *
 * With the whole update refused, a later change to the same field replaces what the refused one
 * would have: the server never had the refused value, and would call the change out of date. With
 * only some `columns` of a task refused it already is, and stays so (ADR 0005).
 */
export function dropRefused<T extends Update>(
  refused: Update,
  later: readonly T[],
  synced: object | undefined,
  columns?: readonly string[],
): T[] {
  const before = refused.original as Row;
  const values = refused.changes as Row;
  const row: Row = {};
  for (const field of Object.keys(values)) {
    if (!columns || columns.includes(field)) row[field] = { ...before, ...synced }[field];
  }
  refused.modified = { ...(refused.modified as Row), ...row };
  return setUnderAll(later, row, (mutation) => {
    if (columns) return;
    const original = { ...(mutation.original as Row) };
    for (const field of Object.keys(mutation.changes)) {
      if (field in row && original[field] === values[field]) original[field] = before[field];
    }
    mutation.original = original;
  });
}

/**
 * Has the `later` updates of a row keep the fields of a change that the server has taken, except
 * those they changed too, and returns the ones it went through. What each replaces in its own
 * fields stays as it was: the server is to compare it with what it holds (ADR 0005).
 */
export const keepUnder = <T extends Update>(taken: object, later: readonly T[]) =>
  setUnderAll(later, { ...taken });

/** Sets `row`, which it uses up, under each update until one has the row anew or deletes it. */
function setUnderAll<T extends Update>(
  later: readonly T[],
  row: Row,
  correct: (mutation: T) => void = () => {},
) {
  const corrected: T[] = [];
  for (const mutation of later) {
    if (mutation.type !== 'update' || Object.keys(row).length === 0) break;
    correct(mutation);
    const placed = 'position' in mutation.changes;
    setUnder(mutation, row);
    corrected.push(mutation);
    // Dropped, its position goes from the ones after it too.
    if (placed && !('position' in mutation.changes))
      row.position = (mutation.modified as Row).position;
    // From here on the row has this one's values.
    for (const field of settledBy(mutation.changes)) delete row[field];
  }
  return corrected;
}

type Write = Pick<PendingMutation, 'type' | 'globalKey'> & { optimistic: boolean };

/**
 * Keeps a row that `older` writes deleted off the screen, though this page changed it before it
 * knew. An update shows as the whole row, which would bring it back until the server refuses it.
 */
export function hideDeleted(
  mutations: readonly Write[],
  older: readonly Omit<Write, 'optimistic'>[],
) {
  for (const mutation of mutations) {
    if (mutation.type !== 'update') continue;
    const last = older.findLast(
      ({ type, globalKey }) => globalKey === mutation.globalKey && type !== 'update',
    );
    if (last?.type === 'delete') mutation.optimistic = false;
  }
}

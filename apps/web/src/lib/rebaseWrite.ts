import type { PendingMutation } from '@tanstack/db';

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
      for (const [field, value] of Object.entries(write.changes as Row)) {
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

import type { PendingMutation } from '@tanstack/db';

type Update = Pick<PendingMutation, 'type' | 'globalKey' | 'original' | 'modified' | 'changes'>;

/**
 * Has a write that goes after `older` ones, but was made before this page knew of them, replace
 * what they leave. The server compares what a task edit replaces with what it holds (ADR 0005), so
 * once it has the older edit it would refuse the newer one. `rebased` names the fields that such
 * writes have changed: the next one to change a field replaces what the one before it left.
 */
export function rebaseWrite<T extends Update>(
  mutations: readonly T[],
  older: readonly Update[],
  rebased: Set<string>,
): T[] {
  return mutations.map((mutation) => {
    if (mutation.type !== 'update') return mutation;
    const original = { ...(mutation.original as Record<string, unknown>) };
    for (const field of Object.keys(mutation.changes)) {
      const name = `${mutation.globalKey} ${field}`;
      if (rebased.has(name)) continue;
      rebased.add(name);
      for (const { type, globalKey, ...write } of older) {
        if (type !== 'update' || globalKey !== mutation.globalKey) continue;
        const before = write.original as Record<string, unknown>;
        // Unless this page replaced something else, such as its own edit from earlier.
        if (field in write.changes && before[field] === original[field])
          original[field] = (write.modified as Record<string, unknown>)[field];
      }
    }
    return { ...mutation, original };
  });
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

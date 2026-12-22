import { useRef, useState } from 'react';

type Row = { id: string };

/** The rows either side of `id` in `order`, which its new position goes between. */
export function neighbours<T extends Row>(order: readonly T[], id: string) {
  const index = order.findIndex((row) => row.id === id);
  return { before: order[index - 1] ?? null, after: order[index + 1] ?? null };
}

/** `order` with `id` moved `by` places, or null when it is already at that end. */
export function stepped<T extends Row>(order: readonly T[], id: string, by: number): T[] | null {
  const from = order.findIndex((row) => row.id === id);
  const to = from + by;
  if (from < 0 || by === 0 || to < 0 || to >= order.length) return null;
  const next = [...order];
  const [row] = next.splice(from, 1);
  next.splice(to, 0, row!);
  return next;
}

/**
 * A list that is put in order by dragging or by steps, as status settings and the rail do.
 * `move` writes one row's new place between its new neighbours.
 *
 * A drag shows the order it leaves until the write reaches the collection, so a dropped row
 * does not jump back for a frame. A refused move puts the collection back to the order the
 * drag began from, and the list shows that.
 */
export function useHeldOrder<T extends Row>(
  rows: readonly T[],
  move: (id: string, before: T | null, after: T | null) => void,
) {
  const key = rows.map((row) => row.id).join();
  const [held, setHeld] = useState<{ order: T[]; basis: string } | null>(null);
  if (held && held.basis !== key) setHeld(null);
  // Held rows are drawn as they are now, in the order the drag left them.
  const current = new Map(rows.map((row) => [row.id, row]));
  const shown =
    held && held.basis === key ? held.order.map((row) => current.get(row.id) ?? row) : [...rows];
  const latest = useRef(shown);
  latest.current = shown;

  const settle = (id: string, order: T[]) => {
    const index = order.findIndex((row) => row.id === id);
    if (index < 0 || index === rows.findIndex((row) => row.id === id)) {
      setHeld(null);
      return false;
    }
    setHeld({ order, basis: key });
    const { before, after } = neighbours(order, id);
    move(id, before, after);
    return true;
  };
  return {
    rows: shown,
    /** The order while a row is dragged over the others; nothing is written yet. */
    reorder: (order: T[]) => setHeld({ order, basis: key }),
    /** Writes where the dragged row was let go. True when it moved. */
    drop: (id: string) => settle(id, latest.current),
    /** Moves a row one place up (-1) or down (1). True when it moved. */
    step: (id: string, by: 1 | -1) => {
      const order = stepped(latest.current, id, by);
      return order ? settle(id, order) : false;
    },
  };
}

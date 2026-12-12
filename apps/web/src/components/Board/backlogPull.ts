import { type RefObject, useRef } from 'react';
import type { DrawerLift } from '@/components/Drawer/lift';
import { atScrollEdge, boardFree, useBoardPull } from './boardPull';

/**
 * Whether a touch on `target` may raise the backlog: the board is free, the drawer rests at its
 * dock with heights to rise to, and whatever scrolls under the finger already rests at its end,
 * so the swipe up could not have scrolled it.
 */
export function canLift(target: Element, surface: Element, lift: DrawerLift) {
  return lift.ready() && boardFree() && atScrollEdge(target, surface, 'bottom');
}

/**
 * A swipe up from a phone board's columns raises the backlog drawer, the mirror of the pull
 * down from the top that opens the switcher (`AppShell/SwitcherPull.tsx`). It begins on the
 * board's background or a column already scrolled to its end, never taking a scroll over: the
 * drawer follows the finger as a pull on its dock does and settles where that would on release
 * (`Drawer`'s `lift`). Sideways belongs to the column swipes, a still hold to a card.
 *
 * A fling that carries a column into its end still bounces there (`lib/scrollBounce.ts`), and
 * only a touch that begins at the end, from rest, lifts the drawer: the bounce plays after the
 * finger has gone, and a lift holds the column still while the finger is down.
 */
export function useBacklogPull(
  /** The board's columns. */
  surface: RefObject<HTMLElement | null>,
  lift: DrawerLift,
  enabled: boolean,
) {
  const last = useRef(0);
  useBoardPull(surface, {
    enabled,
    direction: 'up',
    canStart: (target, root) => canLift(target, root, lift),
    onStart: () => {
      last.current = 0;
    },
    onMove: ({ dy }) => {
      lift.move(dy - last.current);
      last.current = dy;
    },
    onEnd: ({ dy, vy }) => lift.end(dy, vy),
    onCancel: () => lift.cancel(),
  });
}

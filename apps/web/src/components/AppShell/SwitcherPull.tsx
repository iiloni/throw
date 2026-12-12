import { useReducedMotion } from 'motion/react';
import type { RefObject } from 'react';
import {
  atScrollEdge,
  boardFree,
  createPullCue,
  followPull,
  pullsFrom,
  releasePull,
  useBoardPull,
} from '@/components/Board/boardPull';

/** How far the title follows the finger: half its travel, up to here. */
export const MAX_PULL = 64;

/**
 * The pull in progress, which the phone title draws (`ShellMenu`): how far it has come, damped
 * to half the finger's travel up to `MAX_PULL`, and whether letting go would open the switcher.
 */
export const switcherPull = createPullCue(MAX_PULL);

/**
 * Whether a touch beginning on `target` may start a pull: nothing covers the board (an open
 * task, a page or card in the drawer, a raised backlog, a dialog), no card is held or
 * selected, and everything under the finger is scrolled to its top.
 */
export function canPull(target: EventTarget | null, surface: Element) {
  return pullsFrom(target, surface) && boardFree() && atScrollEdge(target, surface, 'top');
}

/**
 * Pulling down at the top of a phone board opens the project switcher on release, as Catch's
 * page pull acts (`PagePull`). The board's title is the cue: it follows the finger down and
 * says what letting go will do, with a haptic as it arms. Only distance commits, never a
 * fling, and a sideways start belongs to the board's column swipes, a still hold to a card's
 * long press (`Board/boardPull.ts`).
 */
export function useSwitcherPull(
  /** Where a pull may begin: the board's page. */
  surface: RefObject<HTMLElement | null>,
  enabled: boolean,
  onOpen: () => void,
) {
  const reducedMotion = useReducedMotion() ?? false;

  useBoardPull(surface, {
    enabled,
    direction: 'down',
    canStart: canPull,
    onStart: () => switcherPull.travel.stop(),
    onMove: ({ dy }) => followPull(switcherPull, dy),
    onEnd: () => {
      if (releasePull(switcherPull, reducedMotion)) onOpen();
    },
    onCancel: () => releasePull(switcherPull, reducedMotion),
  });
}

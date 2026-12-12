import { useReducedMotion } from 'motion/react';
import { type RefObject, useState } from 'react';
import {
  boardFree,
  createPullCue,
  followPull,
  type PullCue,
  releasePull,
  useBoardPull,
} from './boardPull';

/** How far the closed tasks' pill peeks in at the screen's edge: half the finger's travel, up to here. */
export const MAX_PEEK = 72;
/**
 * Android's back gesture takes a swipe in from the screen's side, and a pull left that begins
 * this close to the right edge is that, not the board's. Generous enough for its wider settings.
 */
export const BACK_EDGE = 40;

/** Whether `pager` rests at its last page: scrolled to its end, not on its way there. */
export function restsAtEnd(pager: Element) {
  return pager.scrollLeft + pager.clientWidth >= pager.scrollWidth - 1;
}

/**
 * Whether a touch at `x` may pull the closed tasks in: the board is free, the pager rests on
 * its last column, and the touch begins comfortably inside the screen's right edge.
 */
export function canPullClosed(pager: Element | null, x: number) {
  return pager !== null && x < window.innerWidth - BACK_EDGE && restsAtEnd(pager) && boardFree();
}

/**
 * Pulling left past a phone board's last column opens the closed tasks on release, where the
 * done pocket waits for a held card: the board's order runs on from the active columns into
 * what was finished. A pill with the closed count peeks in at the edge as the cue, following the
 * finger with resistance and arming with a haptic past the release distance; only distance
 * commits, as the switcher's pull does. From an earlier column the swipe turns the page as
 * before, and anything not clearly leftward belongs to the columns or a scroll
 * (`boardPull.ts`).
 */
export function useClosedPull(
  /** The board's columns. */
  surface: RefObject<HTMLElement | null>,
  pager: RefObject<HTMLElement | null>,
  {
    enabled,
    onOpen,
  }: {
    /** On the last column, with nothing covering the board. */
    enabled: boolean;
    onOpen: () => void;
  },
): PullCue {
  const reducedMotion = useReducedMotion() ?? false;
  const [cue] = useState(() => createPullCue(MAX_PEEK));
  useBoardPull(surface, {
    enabled,
    direction: 'left',
    canStart: (_target, _surface, at) => canPullClosed(pager.current, at.x),
    onStart: () => cue.travel.stop(),
    onMove: ({ dx }) => followPull(cue, -dx),
    onEnd: () => {
      if (releasePull(cue, reducedMotion)) onOpen();
    },
    onCancel: () => releasePull(cue, reducedMotion),
  });
  return cue;
}

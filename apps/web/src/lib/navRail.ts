import { type MotionValue, useMotionValue, useTransform } from 'motion/react';
import { type RefObject, useEffect, useLayoutEffect } from 'react';
import { animateSteadySpring, springs, stopSteady } from '@/lib/motion';
import { createStore } from '@/lib/store';

/** The desktop navigation rail's two widths. */
export const RAIL_OPEN = 248;
export const RAIL_SHUT = 80;

/**
 * While the desktop rail springs between its widths, how far the page beside it will have
 * widened once it rests (negative while it opens); null while it rests. Boards lay out for
 * that resting width at once (`useWidth`), as they do beside a sliding task pane, instead of
 * re-rendering every card on every frame of the spring (THR-245).
 */
export const railSlide = createStore<number | null>(null);

/**
 * The same for the docked Activity sidebar (THR-280), which springs open beside the rail and
 * narrows the page as the rail does: how far the page will have widened once it rests.
 */
export const sidebarSlide = createStore<number | null>(null);

/**
 * How far the page beside the rail and the Activity sidebar will have widened once both rest,
 * or null while neither moves.
 */
export function pageSlide() {
  const rail = railSlide.get();
  const sidebar = sidebarSlide.get();
  return rail === null && sidebar === null ? null : (rail ?? 0) + (sidebar ?? 0);
}

/** Follows either slide starting, changing or ending. */
export function subscribePageSlide(listener: () => void) {
  const rail = railSlide.subscribe(listener);
  const sidebar = sidebarSlide.subscribe(listener);
  return () => {
    rail();
    sidebar();
  };
}

/**
 * The rail's width as a motion value, springing when `expanded` changes, and how open it is
 * (0 shut, 1 open). The rail's labels, badges and menus fade by how open it is rather than by
 * `expanded`, which flips the moment it is clicked: drawn from the width, they stay in step
 * with the spring and never stand in a rail too narrow for them.
 */
export function useNavRail(
  rail: RefObject<HTMLElement | null>,
  expanded: boolean,
  reduced: boolean,
): { width: MotionValue<number>; open: MotionValue<number>; slack: MotionValue<string> } {
  const width = useMotionValue(expanded ? RAIL_OPEN : RAIL_SHUT);
  const open = useTransform(width, [RAIL_SHUT, RAIL_OPEN], [0, 1]);
  // What the rail's contents, laid out at the open rail's width, overhang the rail by.
  const slack = useTransform(width, (value) => `${RAIL_OPEN - value}px`);
  useLayoutEffect(() => {
    const target = expanded ? RAIL_OPEN : RAIL_SHUT;
    if (width.get() === target) return;
    // Snapped with reduced motion, and with no rail drawn (a phone) to spring.
    if (reduced || !rail.current) {
      width.set(target);
      railSlide.set(null);
      return;
    }
    // From the width drawn now: the motion value can run a frame ahead of the page.
    const drawn = rail.current.getBoundingClientRect().width;
    railSlide.set(drawn - target);
    // By painted frames: the boards beside it lay out for their new width in the first one,
    // which would otherwise carry the rail most of the way in a single jump.
    void animateSteadySpring(width, target, springs.pane).then(() => railSlide.set(null));
    // An interrupting click springs on from here, and sets its own slide in its place.
    return () => stopSteady(width);
  }, [expanded, reduced, rail, width]);
  useEffect(() => () => railSlide.set(null), []);
  return { width, open, slack };
}

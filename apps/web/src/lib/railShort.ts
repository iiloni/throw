import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { usePersistentState } from '@/lib/storage';

/*
 * When the desktop rail is too short for its projects, two of its parts fold into others: the
 * workspace into the logo, and Settings into the account's menu. Both at once, so there are two
 * rails to learn rather than one for each height.
 */

/** A project's row with its gap, at the default text size. */
const ROW = 52;
/**
 * What the whole rail's other parts take, apart from Quiet mode: the logo (52), the workspace (48),
 * its places with Dependency graph (12 + 136), the heading (28), All projects (48), and the foot
 * (17 + 136), less the gap after the last project (4), which need not show.
 */
const FIXED = 473;
const QUIET_MODE = 46;
/** With room for this many projects the whole rail stays, however many more there are. */
export const ENOUGH_PROJECTS = 7;
/** How much more room than it needs a folded rail waits for, so it does not flip at the limit. */
const SLACK = 24;
/** How long a screen keyboard may take to go once its field has lost the focus. */
const KEYBOARD_GONE_MS = 600;

/**
 * Whether a rail with `height` pixels inside its padding folds. It goes by the whole rail on a board,
 * wherever the user is and whatever a notice takes, so nothing folds or unfolds on the way around.
 */
export function foldsRail({
  height,
  projects,
  quiet,
  folded,
}: {
  height: number;
  projects: number;
  /** Whether the workspace has a Quiet mode button. */
  quiet: boolean;
  /** Whether it is folded now. */
  folded: boolean;
}) {
  const room = height - FIXED - (quiet ? QUIET_MODE : 0);
  return room < Math.min(projects, ENOUGH_PROJECTS) * ROW + (folded ? SLACK : 0);
}

const rememberedSchema = z.object({ projects: z.number(), quiet: z.boolean() });

const isTyping = () => {
  const focused = document.activeElement;
  return (
    focused instanceof HTMLElement &&
    (focused.isContentEditable || focused.matches('input, textarea'))
  );
};

/** The rail's height inside its padding, at the default text size; null while there is no rail. */
function useRailHeight(rail: RefObject<HTMLElement | null>, drawn: boolean) {
  const [height, setHeight] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = rail.current;
    if (!drawn || !element) return;
    let last: { width: number; height: number } | null = null;
    let waiting = 0;
    const measure = () => {
      const style = getComputedStyle(element);
      const text = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const inside =
        element.clientHeight -
        (Number.parseFloat(style.paddingTop) || 0) -
        (Number.parseFloat(style.paddingBottom) || 0);
      last = { width: window.innerWidth, height: inside };
      setHeight(inside / (text / 16));
    };
    const resized = () => {
      // Where a screen keyboard makes the page shorter, the rail stays as it is until it has gone.
      const keyboard =
        last !== null &&
        last.width === window.innerWidth &&
        element.clientHeight < last.height &&
        isTyping() &&
        window.matchMedia('(any-pointer: coarse)').matches;
      if (!keyboard) measure();
    };
    const left = () => {
      window.clearTimeout(waiting);
      waiting = window.setTimeout(resized, KEYBOARD_GONE_MS);
    };
    measure();
    const observer = new ResizeObserver(resized);
    observer.observe(element);
    document.addEventListener('focusout', left);
    return () => {
      observer.disconnect();
      window.clearTimeout(waiting);
      document.removeEventListener('focusout', left);
      setHeight(null);
    };
  }, [rail, drawn]);
  return height;
}

/**
 * Whether the rail is folded, and whether that was just worked out for a rail that has only now
 * appeared, which is then drawn so at once rather than folding in sight. At a start the device can
 * have only some of the projects, and nobody has said yet whether there is a quiet mode (null): until
 * then the last ones on this device count, so that the rail does not unfold and fold again.
 */
export function useRailShort(
  rail: RefObject<HTMLElement | null>,
  drawn: boolean,
  { projects, caughtUp, quiet }: { projects: number; caughtUp: boolean; quiet: boolean | null },
) {
  const [remembered, remember] = usePersistentState('throw-rail-fit', rememberedSchema, {
    projects: 0,
    quiet: false,
  });
  const measured = useRailHeight(rail, drawn);
  const folded = useRef(false);
  const [settled, setSettled] = useState(false);
  const count = caughtUp ? projects : Math.max(projects, remembered.projects);
  const hasQuiet = quiet ?? remembered.quiet;
  const short = foldsRail({
    // Before the rail can be measured: the window less the rail's own padding.
    height: measured ?? window.innerHeight - 24,
    projects: count,
    quiet: hasQuiet,
    folded: folded.current,
  });
  useEffect(() => {
    folded.current = drawn && short;
  }, [drawn, short]);
  useEffect(() => {
    if (count !== remembered.projects || hasQuiet !== remembered.quiet)
      remember({ projects: count, quiet: hasQuiet });
  }, [count, hasQuiet, remembered.projects, remembered.quiet, remember]);
  const ready = measured !== null;
  useEffect(() => {
    if (!ready) return setSettled(false);
    const frame = requestAnimationFrame(() => setSettled(true));
    return () => cancelAnimationFrame(frame);
  }, [ready]);
  return { short, settled };
}

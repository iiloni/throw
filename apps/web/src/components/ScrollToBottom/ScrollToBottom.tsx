import { ArrowDown } from 'lucide-react';
import { AnimatePresence, animate, cancelFrame, frame, useReducedMotion } from 'motion/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { FloatingToolbar } from '@/components/FloatingToolbar/FloatingToolbar';
import { IconButton } from '@/components/IconButton/IconButton';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';

/** How far the end must be out of view before the jump is offered, as in Catch. */
export const END_FAR = 160;

/** Whether `element` has content scrolled out at its top or bottom, and its end well away. */
export interface ScrollEdges {
  top: boolean;
  bottom: boolean;
  far: boolean;
}

const NO_EDGES: ScrollEdges = { top: false, bottom: false, far: false };

/**
 * Catch's scroll edges for a full-screen page: what its top and bottom blurs and the jump to
 * the end follow. It follows scrolling and the content's size.
 */
export function useScrollEdges(element: HTMLElement | null): ScrollEdges {
  const [edges, setEdges] = useState(NO_EDGES);
  useEffect(() => {
    if (!element) {
      setEdges(NO_EDGES);
      return;
    }
    const update = () => {
      const below = element.scrollHeight - element.scrollTop - element.clientHeight;
      const top = element.scrollTop > 1;
      const bottom = below > 1;
      const far = below > END_FAR;
      setEdges((edges) =>
        edges.top === top && edges.bottom === bottom && edges.far === far
          ? edges
          : { top, bottom, far },
      );
    };
    update();
    element.addEventListener('scroll', update, { passive: true });
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(element);
    if (element.firstElementChild) observer?.observe(element.firstElementChild);
    return () => {
      element.removeEventListener('scroll', update);
      observer?.disconnect();
    };
  }, [element]);
  return edges;
}

/** Frames a followed goal must hold still for before the scroll lets it go. */
const STILL_FRAMES = 6;
/** Longest a scroll keeps following its goal once it has arrived (ms). */
const FOLLOW_FOR = 3000;

/**
 * Scrolls `element` to `goal()`, frame by frame toward wherever the goal is on each frame: the
 * browser's smooth scroll aims at the goal as it was asked, and stops short when what it passes
 * grows (comments taking their editors as they come into view). With `follow`, it then keeps
 * to the goal until it has held still for a few frames (a card still laying out, a dock or
 * keyboard going) once `until` holds, and `instant` lands there without the spring, for reduced
 * motion. The reader's own scroll ends it, and `onSettle` is told once it has ended either way.
 * Returns a function that stops it.
 *
 * Each step is measured and written after motion has drawn the frame (`frame.postRender`): a
 * scroll written while one spring in the content has moved and another has not would be
 * clamped to the shorter content in between, and taken back on screen.
 */
export function scrollToward(
  element: HTMLElement,
  goal: () => number,
  {
    follow = false,
    instant = false,
    until,
    onSettle,
  }: { follow?: boolean; instant?: boolean; until?: () => boolean; onSettle?: () => void } = {},
) {
  const from = element.scrollTop;
  let controls: ReturnType<typeof animate> | null = null;
  let progress = 0;
  let settled = false;
  const stop = () => {
    controls?.stop();
    settle();
  };
  const settle = () => {
    cancelFrame(step);
    cancelFrame(keepStep);
    element.removeEventListener('wheel', stop);
    element.removeEventListener('touchstart', stop);
    if (settled) return;
    settled = true;
    onSettle?.();
  };
  function step() {
    element.scrollTop = from + (goal() - from) * Math.min(progress, 1);
  }
  let started = 0;
  let last = Number.NaN;
  let still = 0;
  function keepStep() {
    const to = goal();
    still = Math.abs(to - last) < 0.5 ? still + 1 : 0;
    last = to;
    element.scrollTop = to;
    if ((still >= STILL_FRAMES && (until?.() ?? true)) || performance.now() - started > FOLLOW_FOR)
      settle();
    else frame.postRender(keepStep);
  }
  const keep = () => {
    started = performance.now();
    keepStep();
  };
  element.addEventListener('wheel', stop, { passive: true });
  element.addEventListener('touchstart', stop, { passive: true });
  if (instant) {
    if (follow) keep();
    else {
      element.scrollTop = goal();
      settle();
    }
    return stop;
  }
  controls = animate(0, 1, {
    ...springs.pane,
    onUpdate: (value) => {
      progress = value;
      frame.postRender(step);
    },
    onComplete: () => {
      progress = 1;
      frame.postRender(() => {
        if (settled) return;
        if (follow) return keep();
        element.scrollTop = goal();
        settle();
      });
    },
  });
  return stop;
}

/** The furthest `element` scrolls. */
const endOf = (element: HTMLElement) => () =>
  Math.max(element.scrollHeight - element.clientHeight, 0);

/**
 * A jump to the end of `element`, offered while its end is well out of view, or null. Pass
 * the `edges` already followed for the element to share them.
 */
export function useScrollToBottom(element: HTMLElement | null, edges?: ScrollEdges) {
  const own = useScrollEdges(edges ? null : element);
  const far = (edges ?? own).far;
  const reducedMotion = useReducedMotion();
  const stop = useRef<(() => void) | null>(null);
  // A jump under way ends with its scroller.
  useEffect(() => {
    if (!element) return;
    return () => {
      stop.current?.();
      stop.current = null;
    };
  }, [element]);
  const jump = useCallback(() => {
    if (!element) return;
    stop.current?.();
    stop.current = null;
    if (reducedMotion) element.scrollTop = element.scrollHeight;
    else stop.current = scrollToward(element, endOf(element));
  }, [element, reducedMotion]);
  return far && element ? jump : null;
}

/**
 * Catch's jump to the end of the open task, floating above a phone's dock, or in the corner of
 * a desktop task's card or activity pane, while `onJump` is offered. `hidden` slides it away
 * for something that takes its place.
 */
export function ScrollToBottom({
  onJump,
  hidden = false,
  className,
}: {
  onJump: (() => void) | null;
  hidden?: boolean;
  className?: string;
}) {
  return (
    <AnimatePresence>
      {onJump && !hidden && (
        <FloatingToolbar key="scroll" label="Scroll" from="right" className={className}>
          <IconButton
            label="Scroll to bottom"
            // Keep the selection and virtual keyboard while jumping down the task.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              haptics.selection();
              onJump();
            }}
            tooltipSide="top"
            className="size-11 rounded-[calc(var(--dock-radius)-0.25rem)] [&_svg]:size-5"
          >
            <ArrowDown />
          </IconButton>
        </FloatingToolbar>
      )}
    </AnimatePresence>
  );
}

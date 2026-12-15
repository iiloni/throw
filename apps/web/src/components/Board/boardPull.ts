import { animate, type MotionValue, motionValue } from 'motion/react';
import { type RefObject, useEffect, useRef } from 'react';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { createStore } from '@/lib/store';
import { drag, isPrimed } from './drag';
import { board } from './state';

/**
 * The pulls a phone board takes from its own surface (ADR 0009): down from the top for the
 * project switcher (`AppShell/SwitcherPull.tsx`), up from the foot for the backlog
 * (`backlogPull.ts`), and left past the last column for the closed tasks (`closedPull.ts`).
 * Each claims a touch by the same rules, so they share them here: what may start one, which
 * way a touch must set off to be one, and the touch's life from there.
 */

/** Android's first touchmove can already be this far along; a later claim is not cancelable. */
export const MOVE_TOLERANCE = 4;
/** A touch held this long before moving belongs to a card's long press (`Board/drag.ts`). */
export const HOLD_MS = 260;
/** How much further along its own axis than across it a touch must set off to be a pull. */
const LEAD = 1.3;
/** A release this long after the last move is a stop, not a fling (ms). */
const FLING_WITHIN = 100;

export type PullDirection = 'up' | 'down' | 'left' | 'right';

/** Finger travel past this distance commits a pull that opens something on release. */
export const RELEASE_DISTANCE = 90;

/**
 * What a pull that opens something draws while it is under way: how far its cue has come,
 * damped to half the finger's travel up to `max`, and whether letting go would open it.
 */
export type PullCue = {
  travel: MotionValue<number>;
  armed: ReturnType<typeof createStore<boolean>>;
  max: number;
};

export function createPullCue(max: number): PullCue {
  return { travel: motionValue(0), armed: createStore(false), max };
}

/** Where a pull's cue stands for a finger `distance` along it: resistance, then a stop. */
export function damped(distance: number, max: number) {
  return Math.min(Math.max(0, distance) * 0.5, max);
}

/** The finger is `distance` along the pull: the cue follows, and arms with a haptic past the release. */
export function followPull(cue: PullCue, distance: number) {
  cue.travel.set(damped(distance, cue.max));
  const past = distance > RELEASE_DISTANCE;
  if (past !== cue.armed.get()) {
    cue.armed.set(past);
    if (past) haptics.threshold();
  }
}

/**
 * The finger let go or the pull was cancelled: the cue springs home (in place at once with
 * reduced motion). Returns whether it was armed, so letting go opens what it pulled.
 */
export function releasePull(cue: PullCue, reducedMotion: boolean) {
  const open = cue.armed.get();
  cue.armed.set(false);
  animate(cue.travel, 0, reducedMotion ? { duration: 0 } : springs.snappy);
  return open;
}

/**
 * Whether nothing has the board: no open task, selection, held or primed card, selected text,
 * dialog, menu or list, and the drawer not raised. A page or card in the drawer is a dialog.
 */
export function boardFree() {
  const state = board.get();
  if (state.openTaskId !== null || state.selection.length > 0) return false;
  if (drag.get() || isPrimed()) return false;
  const selection = window.getSelection();
  if (selection && !selection.isCollapsed) return false;
  if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return false;
  return !document.querySelector(
    '[data-drawer][data-detent="half"], [data-drawer][data-detent="full"]',
  );
}

/** Whether `target`, inside `surface`, is somewhere a pull may begin: not a field or the drawer. */
export function pullsFrom(target: EventTarget | null, surface: Element): target is Element {
  return (
    target instanceof Element &&
    surface.contains(target) &&
    !target.closest(
      'input, textarea, select, [contenteditable], [role="slider"], [data-drawer], [data-no-pull]',
    )
  );
}

/**
 * Whether everything that scrolls between `target` and `surface` (and the page) already rests
 * at `edge`, so a pull past it would only have met the edge: a pull never takes a scroll over.
 */
export function atScrollEdge(target: Element, surface: Element, edge: 'top' | 'bottom') {
  const page = document.scrollingElement;
  if (page && !rests(page, edge, window.scrollY)) return false;
  for (
    let parent: Element | null = target;
    parent && parent !== surface;
    parent = parent.parentElement
  ) {
    if (/(auto|scroll)/.test(getComputedStyle(parent).overflowY) && !rests(parent, edge))
      return false;
  }
  return true;
}

function rests(element: Element, edge: 'top' | 'bottom', top = element.scrollTop) {
  return edge === 'top'
    ? top <= 1
    : top + element.clientHeight >= element.scrollHeight - 1 || element.scrollHeight === 0;
}

/**
 * Whether a touch that has set off by (`dx`, `dy`) is going `direction`: clearly more along it
 * than across it. Anything else belongs to someone else (the column swipes, a scroll).
 */
export function claims(direction: PullDirection, dx: number, dy: number) {
  const along = { up: -dy, down: dy, left: -dx, right: dx }[direction];
  const across = direction === 'up' || direction === 'down' ? dx : dy;
  return along > 0 && along >= Math.abs(across) * LEAD;
}

export type PullMove = {
  /** Travel since the touch began. */
  dx: number;
  dy: number;
};
export type PullRelease = PullMove & {
  /** The finger's speed as it let go (px/s), or 0 when it had stopped. */
  vx: number;
  vy: number;
};

/**
 * One finger's pull `direction` on `surface`, once `canStart` lets a touch begin there and it
 * sets off that way before a card's long press would take it. From then on it is the pull's:
 * the page does not scroll under it and the tap beneath it is swallowed. A card taking the
 * touch, a second finger or a cancelled touch cancels it; letting go ends it.
 */
export function useBoardPull(
  surface: RefObject<HTMLElement | null>,
  {
    enabled,
    direction,
    canStart,
    onStart,
    onMove,
    onEnd,
    onCancel,
  }: {
    enabled: boolean;
    direction: PullDirection;
    /** Read as the touch begins, before anything moves, with where on the screen it began. */
    canStart: (target: Element, surface: HTMLElement, at: { x: number; y: number }) => boolean;
    /** The touch became a pull. */
    onStart?: () => void;
    onMove: (move: PullMove) => void;
    onEnd: (release: PullRelease) => void;
    onCancel: () => void;
  },
) {
  const latest = useRef({ direction, canStart, onStart, onMove, onEnd, onCancel });
  latest.current = { direction, canStart, onStart, onMove, onEnd, onCancel };

  useEffect(() => {
    const root = surface.current;
    if (!root || !enabled) return;
    type Point = { x: number; y: number; time: number };
    let gesture: {
      id: number;
      start: Point;
      last: Point;
      velocity: { x: number; y: number };
      dragging: boolean;
    } | null = null;
    let suppressClick = false;
    let clickTimer: ReturnType<typeof setTimeout> | undefined;
    /**
     * Where the touch began. A touch's events go to that element even once a render has
     * removed it (sync replacing what was under the finger), and then never reach the surface,
     * so the gesture follows it there too.
     */
    let touched: EventTarget | null = null;

    function follow(target: EventTarget | null) {
      unfollow();
      touched = target;
      touched?.addEventListener('touchmove', onLostMove, { passive: false });
      touched?.addEventListener('touchend', onLostEnd);
      touched?.addEventListener('touchcancel', onLostEnd);
    }

    function unfollow() {
      touched?.removeEventListener('touchmove', onLostMove);
      touched?.removeEventListener('touchend', onLostEnd);
      touched?.removeEventListener('touchcancel', onLostEnd);
      touched = null;
    }

    /** Only once the element has left the surface: while in it, its events bubble there. */
    const lost = (event: Event) => !(event.target instanceof Node && root?.contains(event.target));
    const onLostMove = (event: Event) => {
      if (lost(event)) onTouchMove(event);
    };
    const onLostEnd = (event: Event) => {
      if (lost(event)) onTouchEnd(event);
    };

    function cancel() {
      if (gesture?.dragging) latest.current.onCancel();
      gesture = null;
      unfollow();
    }

    function onTouchStart(event: Event) {
      const { touches, target, timeStamp } = event as TouchEvent;
      cancel();
      clearTimeout(clickTimer);
      suppressClick = false;
      const touch = touches[0];
      if (touches.length !== 1 || !touch || !root || !pullsFrom(target, root)) return;
      const start = { x: touch.clientX, y: touch.clientY, time: timeStamp };
      if (!latest.current.canStart(target, root, start)) return;
      gesture = {
        id: touch.identifier,
        start,
        last: start,
        velocity: { x: 0, y: 0 },
        dragging: false,
      };
      follow(target);
    }

    function onTouchMove(event: Event) {
      if (!gesture) return;
      const move = event as TouchEvent;
      const touch = move.touches[0];
      if (
        move.touches.length !== 1 ||
        touch?.identifier !== gesture.id ||
        move.defaultPrevented ||
        !move.cancelable ||
        // A card held still became a selection or a drag; the board has the touch now.
        isPrimed() ||
        drag.get()
      )
        return cancel();
      const point = { x: touch.clientX, y: touch.clientY, time: move.timeStamp };
      const dx = point.x - gesture.start.x;
      const dy = point.y - gesture.start.y;
      if (!gesture.dragging) {
        if (Math.hypot(dx, dy) < MOVE_TOLERANCE) return;
        // Any other way belongs to the column swipes or a scroll, holding to a card's long press.
        if (
          !claims(latest.current.direction, dx, dy) ||
          point.time - gesture.start.time >= HOLD_MS
        ) {
          gesture = null;
          unfollow();
          return;
        }
        gesture.dragging = true;
        suppressClick = true;
        latest.current.onStart?.();
      }
      move.preventDefault();
      const elapsed = Math.max(1, point.time - gesture.last.time);
      gesture.velocity = {
        x: ((point.x - gesture.last.x) / elapsed) * 1000,
        y: ((point.y - gesture.last.y) / elapsed) * 1000,
      };
      gesture.last = point;
      latest.current.onMove({ dx, dy });
    }

    function onTouchEnd(event: Event) {
      const { type, touches, defaultPrevented, timeStamp } = event as TouchEvent;
      const finished = gesture;
      gesture = null;
      unfollow();
      if (!finished?.dragging) return;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        suppressClick = false;
      }, 400);
      if (type === 'touchcancel' || defaultPrevented || touches.length > 0)
        return latest.current.onCancel();
      const flung = timeStamp - finished.last.time < FLING_WITHIN;
      latest.current.onEnd({
        dx: finished.last.x - finished.start.x,
        dy: finished.last.y - finished.start.y,
        vx: flung ? finished.velocity.x : 0,
        vy: flung ? finished.velocity.y : 0,
      });
    }

    function onClick(event: Event) {
      if (!suppressClick) return;
      suppressClick = false;
      event.preventDefault();
      event.stopPropagation();
    }

    root.addEventListener('touchstart', onTouchStart, { passive: true });
    root.addEventListener('touchmove', onTouchMove, { passive: false });
    root.addEventListener('touchend', onTouchEnd);
    root.addEventListener('touchcancel', onTouchEnd);
    root.addEventListener('click', onClick, true);
    return () => {
      cancel();
      clearTimeout(clickTimer);
      root.removeEventListener('touchstart', onTouchStart);
      root.removeEventListener('touchmove', onTouchMove);
      root.removeEventListener('touchend', onTouchEnd);
      root.removeEventListener('touchcancel', onTouchEnd);
      root.removeEventListener('click', onClick, true);
    };
  }, [surface, enabled]);
}

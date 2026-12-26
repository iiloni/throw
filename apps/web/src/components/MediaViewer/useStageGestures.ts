import type { MotionValue } from 'motion/react';
import { type PointerEvent, type RefObject, useRef } from 'react';
import { haptics } from '@/lib/haptics';
import type { Point } from './transform';
import type { PhotoZoom } from './usePhotoZoom';

/** How far a pointer goes before it means a drag rather than a tap. */
const SLOP = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
/** Let go beyond this, or faster than this in pixels a second, a drag does what it began. */
const CLOSE_PX = 110;
const FLICK = 450;
/** A pointer that rested this long before it let go flings nothing. */
const REST_MS = 80;
/** The bottom of a player, where its own controls are dragged. */
const PLAYER_CONTROLS_PX = 96;

/** `page` and `close` move the whole stage, `pan` and `pinch` the photo on it. */
type Mode = 'page' | 'close' | 'pan' | 'pinch' | 'ignored';
type Gesture = {
  mode: Mode | null;
  isTouch: boolean;
  start: Point;
  /** Where the stage was when it was caught. */
  from: number;
  samples: Array<Point & { time: number }>;
  isBeyond: boolean;
};

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The speed at the end of a drag, in pixels a second. */
function velocityOf(samples: Gesture['samples'], now: number): Point {
  const last = samples.at(-1);
  const first = samples.find(({ time }) => now - time < 100);
  if (!last || !first || now - last.time > REST_MS || last.time - first.time < 5)
    return { x: 0, y: 0 };
  const seconds = (last.time - first.time) / 1000;
  return { x: (last.x - first.x) / seconds, y: (last.y - first.y) / seconds };
}

/**
 * Fingers and the mouse on the stage. A whole photo turns the page sideways and closes downwards, a
 * zoomed one is moved about, and two fingers zoom. A player keeps the mouse and its own controls.
 */
export function useStageGestures({
  stage,
  zoom,
  trackX,
  dragY,
  canPage,
  onPage,
  onSettle,
  onClose,
  onTap,
}: {
  stage: RefObject<HTMLElement | null>;
  zoom: PhotoZoom | null;
  trackX: MotionValue<number>;
  dragY: MotionValue<number>;
  canPage: (direction: 1 | -1) => boolean;
  onPage: (direction: 1 | -1) => void;
  /** Lets the stage go back to where it rests. */
  onSettle: () => void;
  onClose: () => void;
  /** One tap of a finger on a photo. */
  onTap: () => void;
}) {
  const pointers = useRef(new Map<number, Point>());
  const gesture = useRef<Gesture | null>(null);
  const lastTap = useRef<{ time: number; at: Point } | null>(null);

  /** From the stage's centre, as the photo is placed. */
  const pointOf = ({ clientX, clientY }: PointerEvent): Point => {
    const rect = stage.current?.getBoundingClientRect();
    return {
      x: clientX - (rect?.left ?? 0) - (rect?.width ?? 0) / 2,
      y: clientY - (rect?.top ?? 0) - (rect?.height ?? 0) / 2,
    };
  };

  function capture(event: PointerEvent) {
    stage.current?.setPointerCapture(event.pointerId);
  }

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0 || !(event.target instanceof Element)) return;
    if (event.target.closest('button')) return;
    const isTouch = event.pointerType !== 'mouse';
    const player = event.target.closest('video, audio');
    if (player) {
      const controls = player.getBoundingClientRect().bottom - PLAYER_CONTROLS_PX;
      if (!isTouch || player.tagName === 'AUDIO' || event.clientY > controls) return;
    }
    const at = pointOf(event);
    // Whatever was missed of a gesture before, a first finger starts anew.
    if (event.isPrimary) pointers.current.clear();
    if (pointers.current.size === 0) {
      trackX.stop();
      dragY.stop();
      zoom?.hold();
      gesture.current = {
        mode: null,
        isTouch,
        start: at,
        from: trackX.get(),
        samples: [{ ...at, time: event.timeStamp }],
        isBeyond: false,
      };
    } else if (pointers.current.size === 1 && zoom && gesture.current) {
      if (gesture.current.mode === 'page' || gesture.current.mode === 'close') onSettle();
      gesture.current.mode = 'pinch';
    } else return;
    pointers.current.set(event.pointerId, at);
    // A player's taps have to reach it, so there the stage waits for a drag.
    if (!player) capture(event);
  }

  function modeOf(dx: number, dy: number): Mode {
    if (zoom?.isZoomed()) return 'pan';
    if (Math.abs(dx) > Math.abs(dy)) return 'page';
    return dy > 0 ? 'close' : 'ignored';
  }

  function onPointerMove(event: PointerEvent) {
    const before = pointers.current.get(event.pointerId);
    const current = gesture.current;
    if (!before || !current) return;
    const at = pointOf(event);
    pointers.current.set(event.pointerId, at);
    if (current.mode === 'pinch') {
      const other = [...pointers.current].find(([id]) => id !== event.pointerId)?.[1];
      const spread = other ? distance(before, other) : 0;
      if (other && spread)
        zoom?.zoomBy(distance(at, other) / spread, middle(before, other), middle(at, other));
      return;
    }
    current.samples.push({ ...at, time: event.timeStamp });
    if (current.samples.length > 20) current.samples.shift();
    if (!current.mode) {
      if (distance(at, current.start) < SLOP) return;
      current.mode = modeOf(at.x - current.start.x, at.y - current.start.y);
      if (current.mode === 'ignored') return;
      capture(event);
      // It moves from here, so that it does not jump by the slop.
      current.start = at;
      return;
    }
    if (current.mode === 'pan') zoom?.moveBy({ x: at.x - before.x, y: at.y - before.y });
    if (current.mode === 'page') {
      const dx = at.x - current.start.x;
      trackX.set(current.from + (canPage(dx < 0 ? 1 : -1) ? dx : dx * 0.25));
    }
    if (current.mode === 'close') {
      const dy = Math.max(0, at.y - current.start.y);
      dragY.set(dy);
      if (dy > CLOSE_PX !== current.isBeyond) {
        current.isBeyond = !current.isBeyond;
        if (current.isTouch) haptics.threshold();
      }
    }
  }

  function tap(at: Point, time: number, isTouch: boolean) {
    if (!zoom) return;
    const last = lastTap.current;
    if (last && time - last.time < DOUBLE_TAP_MS && distance(last.at, at) < DOUBLE_TAP_PX) {
      lastTap.current = null;
      // Undoes what the first of the two did.
      if (isTouch) onTap();
      zoom.toggle(at);
      return;
    }
    lastTap.current = { time, at };
    if (isTouch) onTap();
  }

  function finish(event: PointerEvent, isCancelled: boolean) {
    const current = gesture.current;
    if (!pointers.current.delete(event.pointerId) || !current) return;
    if (pointers.current.size) {
      // The finger that stays moves the photo on, without a jump.
      const [rest] = pointers.current.values();
      current.mode = zoom?.isZoomed() ? 'pan' : 'ignored';
      current.samples = rest ? [{ ...rest, time: event.timeStamp }] : [];
      return;
    }
    gesture.current = null;
    const at = pointOf(event);
    const velocity = velocityOf(current.samples, event.timeStamp);
    if (current.mode) lastTap.current = null;
    if (current.mode === 'pan' && !isCancelled) return zoom?.fling(velocity);
    if (current.mode === 'page' && !isCancelled) {
      const dx = at.x - current.start.x;
      const width = stage.current?.clientWidth ?? 0;
      const isFlick = Math.abs(velocity.x) > FLICK && velocity.x * dx > 0;
      const direction = dx < 0 ? 1 : -1;
      if ((isFlick || Math.abs(dx) > width / 3) && canPage(direction)) {
        if (current.isTouch) haptics.selection();
        return onPage(direction);
      }
    }
    if (current.mode === 'close' && !isCancelled) {
      const dy = at.y - current.start.y;
      if (velocity.y > -100 && (dy > CLOSE_PX || (dy > 0 && velocity.y > FLICK))) return onClose();
    }
    onSettle();
    if (!current.mode && !isCancelled) tap(at, event.timeStamp, current.isTouch);
  }

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: (event: PointerEvent) => finish(event, false),
    onPointerCancel: (event: PointerEvent) => finish(event, true),
    onLostPointerCapture: (event: PointerEvent) => {
      // A player gives up a finger as the stage takes it.
      if (event.target === event.currentTarget) finish(event, true);
    },
  };
}

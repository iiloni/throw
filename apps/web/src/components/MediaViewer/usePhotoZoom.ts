import { animate, type MotionValue, useMotionValue, useReducedMotion } from 'motion/react';
import { useLayoutEffect, useMemo } from 'react';
import { springs } from '@/lib/motion';
import {
  constrain,
  maxScale,
  type Point,
  REST,
  type Size,
  type Transform,
  tapScale,
  zoomAt,
} from './transform';

/** How a photo is zoomed and moved: by fingers, the wheel, keys and buttons. */
export type PhotoZoom = {
  scale: MotionValue<number>;
  max: number;
  isZoomed: () => boolean;
  /** Stops it where it is, as when a finger lands on it. */
  hold: () => void;
  moveBy: (by: Point) => void;
  /** Goes on after a finger let go at this speed, in pixels a second. */
  fling: (velocity: Point) => void;
  /** Zooms by a factor around a point from the stage's centre, which may move meanwhile. */
  zoomBy: (factor: number, from: Point, to?: Point) => void;
  /** The same in one gentle move, for a key or a button. */
  stepBy: (factor: number) => void;
  /** A double tap: closer to that point, or back to the whole photo. */
  toggle: (at: Point) => void;
  reset: () => void;
};

/** How much of a second's movement a flung photo still makes. */
const FLING_S = 0.18;

export function usePhotoZoom(image: Size | null, fitted: Size, viewport: Size) {
  const reduced = useReducedMotion();
  const scale = useMotionValue(1);
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const max = image ? maxScale(image, fitted) : 1;
  const { width, height } = fitted;
  const { width: viewportWidth, height: viewportHeight } = viewport;
  const zoom = useMemo<PhotoZoom>(() => {
    const size = { width, height };
    const stage = { width: viewportWidth, height: viewportHeight };
    /** Where it is, or is on its way to. */
    let goal: Transform | null = null;
    const now = (): Transform => ({ scale: scale.get(), x: x.get(), y: y.get() });
    const hold = () => {
      goal = null;
      for (const value of [scale, x, y]) value.stop();
    };
    const put = (next: Transform) => {
      hold();
      const bounded = constrain(next, size, stage, max);
      scale.set(bounded.scale);
      x.set(bounded.x);
      y.set(bounded.y);
    };
    const glide = (next: Transform) => {
      if (reduced) return put(next);
      hold();
      const bounded = constrain(next, size, stage, max);
      goal = bounded;
      // One spring from rest for all three, so that the point it zooms at stays where it is.
      const still = { ...springs.pane, velocity: 0 };
      void Promise.all([
        animate(scale, bounded.scale, still),
        animate(x, bounded.x, still),
        animate(y, bounded.y, still),
      ]).then(() => {
        if (goal === bounded) goal = null;
      });
    };
    return {
      scale,
      max,
      isZoomed: () => (goal ?? now()).scale > 1.01,
      hold,
      moveBy: (by) => {
        const from = now();
        put({ ...from, x: from.x + by.x, y: from.y + by.y });
      },
      fling: (velocity) => {
        const from = now();
        glide({ ...from, x: from.x + velocity.x * FLING_S, y: from.y + velocity.y * FLING_S });
      },
      zoomBy: (factor, from, to) => {
        const at = now();
        put(zoomAt(at, at.scale * factor, max, from, to));
      },
      stepBy: (factor) => {
        const at = goal ?? now();
        glide(zoomAt(at, at.scale * factor, max, { x: 0, y: 0 }));
      },
      toggle: (at) => {
        const from = now();
        glide(
          (goal ?? from).scale > 1.01 ? REST : zoomAt(from, tapScale(size, stage, max), max, at),
        );
      },
      reset: () => glide(REST),
    };
  }, [scale, x, y, max, width, height, viewportWidth, viewportHeight, reduced]);
  // The stage turned, or the photo's own size came: it still leaves no gap.
  useLayoutEffect(() => zoom.moveBy({ x: 0, y: 0 }), [zoom]);
  return { zoom, x, y };
}

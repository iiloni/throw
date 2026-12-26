export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
/** How a photo lies on the stage: its size against the fitted one, and its centre from the stage's. */
export type Transform = Point & { scale: number };

export const REST: Transform = { scale: 1, x: 0, y: 0 };

const MIN_MAX_SCALE = 8;
const TAP_SCALE = 2.5;

/** A photo's size with all of it in `room`. A small one is not blown up. */
export function fittedSize(image: Size, room: Size): Size {
  if (!image.width || !image.height) return { width: 0, height: 0 };
  const ratio = Math.min(
    1,
    Math.max(1, room.width) / image.width,
    Math.max(1, room.height) / image.height,
  );
  return { width: image.width * ratio, height: image.height * ratio };
}

/** The furthest zoom. A panorama or a long screenshot, tiny when it fits, still gets to twice its own size. */
export const maxScale = (image: Size, fitted: Size) =>
  fitted.width ? Math.max(MIN_MAX_SCALE, (2 * image.width) / fitted.width) : MIN_MAX_SCALE;

/** Where a double tap zooms to: until the photo covers the stage, for one of another shape. */
export function tapScale(fitted: Size, viewport: Size, max: number) {
  if (!fitted.width || !fitted.height) return TAP_SCALE;
  const cover = Math.max(viewport.width / fitted.width, viewport.height / fitted.height);
  return Math.min(max, Math.max(TAP_SCALE, cover));
}

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value)) || 0;

/** The nearest place that leaves no gap at an edge the photo could cover. */
export function constrain(
  { scale, x, y }: Transform,
  fitted: Size,
  viewport: Size,
  max: number,
): Transform {
  const bounded = Math.max(1, Math.min(max, scale));
  return {
    scale: bounded,
    x: clamp(x, Math.max(0, (fitted.width * bounded - viewport.width) / 2)),
    y: clamp(y, Math.max(0, (fitted.height * bounded - viewport.height) / 2)),
  };
}

/** Zooms while the point of the photo under `from` moves to `to`: a cursor, or between two fingers. */
export function zoomAt(
  transform: Transform,
  scale: number,
  max: number,
  from: Point,
  to = from,
): Transform {
  const next = Math.max(1, Math.min(max, scale));
  const ratio = next / transform.scale;
  return {
    scale: next,
    x: to.x - (from.x - transform.x) * ratio,
    y: to.y - (from.y - transform.y) * ratio,
  };
}

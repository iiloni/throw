import { type MotionValue, motionValue } from 'motion/react';
import { createStore } from '@/lib/store';
import type { Box } from './rearrange';

/**
 * The cards of a held selection landing after the one under the finger (THR-193).
 *
 * While held, a selection travels as one copy with a stack drawn behind it (`DragOverlay`). On
 * release the lead copy flies to its card as a single card does (`land` in `drag.ts`), and each
 * of the others gets a copy of its own that leaves the stack from the layer it stood at and
 * flies to where its card landed, a little after the one before it, so the stack fans out
 * into the column. The real cards stay unseen until every copy is home, then all show at once
 * where their copies stand.
 *
 * A copy whose card landed out of sight (scrolled past, under a drawer) heads for the edge of
 * the list it went into and fades there; one sent somewhere that shows no cards shrinks into
 * whatever stands for its status, as the lead does; one whose card is nowhere fades where it is.
 */

/** The stack's layers behind the lead copy while a selection is held. */
export const STACK_LAYERS = 2;
/** Copies flown at most; any further cards appear in place once the rest have landed. */
export const MAX_LANDING_COPIES = 12;
/** How long after the one before it each copy leaves the stack. */
export const LANDING_STAGGER_MS = 24;
/** The latest any copy leaves, however large the selection, so it all stays crisp. */
export const MAX_LANDING_DELAY_MS = 144;
/** How long a copy may chase before it settles where it is. */
export const LANDING_MS = 560;

/** Where a stack layer is drawn, from the lead copy's corner. Deeper copies wait under the last. */
export function stackLayer(depth: number) {
  const layer = Math.min(depth, STACK_LAYERS);
  return { x: layer * 4, y: layer * 5, rotate: layer * 3 };
}

/** When the copy at `depth` (1 for the first behind the lead) leaves the stack. */
export function landingDelay(depth: number) {
  return Math.min((depth - 1) * LANDING_STAGGER_MS, MAX_LANDING_DELAY_MS);
}

export type LandingAim =
  /** Its card is on screen: the copy takes the card's place and width. */
  | { kind: 'card'; box: Box }
  /** Its card landed out of sight: the copy heads for where it went and fades at the edge. */
  | { kind: 'edge'; box: Box }
  /** Sent where no card shows: it shrinks into what stands for the status. */
  | { kind: 'home'; box: Box }
  /** Nowhere to go: it fades where it is. */
  | { kind: 'fade' };

/** The part of `rect` inside `frame`, or null when they do not meet. */
function within(rect: Box, frame: Box): Box | null {
  const x = Math.max(rect.x, frame.x);
  const y = Math.max(rect.y, frame.y);
  const width = Math.min(rect.x + rect.width, frame.x + frame.width) - x;
  const height = Math.min(rect.y + rect.height, frame.y + frame.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/**
 * Where a landing copy is headed, from where its card is (`card`), whether that is drawn
 * (`shown`), the scroller it is seen through (`frame`) and what stands for its status (`home`).
 */
export function landingAim({
  card,
  shown,
  frame,
  home,
}: {
  card: Box | null;
  shown: boolean;
  frame: Box | null;
  home: Box | null;
}): LandingAim {
  if (card && shown) return { kind: 'card', box: card };
  if (card && frame) {
    // Its place clamped into the list's view: the copy goes the way its card went.
    const x = Math.min(Math.max(card.x, frame.x), frame.x + Math.max(0, frame.width - card.width));
    const y = Math.min(
      Math.max(card.y, frame.y - card.height / 2),
      frame.y + frame.height - card.height / 2,
    );
    return { kind: 'edge', box: { ...card, x, y } };
  }
  if (home) return { kind: 'home', box: home };
  return { kind: 'fade' };
}

/** Whether `rect` shows enough of itself in `frame` to fly to. */
export function showsIn(rect: Box, frame: Box | null) {
  const seen = frame && within(rect, frame);
  return Boolean(seen && seen.width >= 8 && seen.height >= 8);
}

/**
 * Which held cards get a copy: those whose cards are on screen first, then the rest, in the
 * order they were held, up to the cap.
 */
export function landingOrder(ids: readonly string[], shown: (id: string) => boolean) {
  const seen = ids.filter(shown);
  const unseen = ids.filter((id) => !seen.includes(id));
  return [...seen, ...unseen].slice(0, MAX_LANDING_COPIES);
}

/** What a copy chases this frame: its corner, width, lean, scale and opacity. */
export type LandingPose = {
  x: number;
  y: number;
  width: number;
  rotate: number;
  scale: number;
  opacity: number;
};

/** The pose a copy rests in at its aim. `from` is the pose it has, for the size it keeps. */
export function landingPose(aim: LandingAim, from: LandingPose, height: number): LandingPose {
  switch (aim.kind) {
    case 'card':
      return {
        x: aim.box.x,
        y: aim.box.y,
        width: aim.box.width,
        rotate: 0,
        scale: 1,
        opacity: 1,
      };
    case 'edge':
      return {
        x: aim.box.x,
        y: aim.box.y,
        width: aim.box.width,
        rotate: 0,
        scale: 0.94,
        opacity: 0,
      };
    case 'home':
      return {
        x: aim.box.x + aim.box.width / 2 - from.width / 2,
        y: aim.box.y + aim.box.height / 2 - height / 2,
        width: from.width,
        rotate: 0,
        scale: 0.2,
        opacity: 0,
      };
    case 'fade':
      return { ...from, rotate: 0, scale: 0.96, opacity: 0 };
  }
}

/**
 * One frame of a copy's chase, eased by the time since the last frame as the lead's flight is,
 * so a slow frame does not slow the landing. Returns the new pose and whether it has arrived.
 */
export function chase(
  pose: LandingPose,
  to: LandingPose,
  elapsed: number,
): { pose: LandingPose; arrived: boolean } {
  const ease = 1 - Math.exp(-elapsed / 60);
  const step = (from: number, target: number) => from + (target - from) * ease;
  const next: LandingPose = {
    x: step(pose.x, to.x),
    y: step(pose.y, to.y),
    width: step(pose.width, to.width),
    rotate: step(pose.rotate, to.rotate),
    scale: step(pose.scale, to.scale),
    opacity: step(pose.opacity, to.opacity),
  };
  const arrived =
    Math.hypot(to.x - next.x, to.y - next.y) < 0.75 &&
    Math.abs(to.width - next.width) < 0.75 &&
    Math.abs(to.rotate - next.rotate) < 0.1 &&
    Math.abs(to.scale - next.scale) < 0.01 &&
    Math.abs(to.opacity - next.opacity) < 0.02;
  return { pose: next, arrived };
}

/** A copy on its way, drawn by `DragOverlay` from these values. */
export type LandingCopy = {
  id: string;
  /** Its layer in the stack it leaves: 1 is just behind the lead. */
  depth: number;
  x: MotionValue<number>;
  y: MotionValue<number>;
  width: MotionValue<number>;
  rotate: MotionValue<number>;
  scale: MotionValue<number>;
  opacity: MotionValue<number>;
};

/** The copies landing now. Empty unless a selection is landing. */
export const landingCopies = createStore<LandingCopy[]>([]);

export function makeCopy(id: string, depth: number, pose: LandingPose): LandingCopy {
  return {
    id,
    depth,
    x: motionValue(pose.x),
    y: motionValue(pose.y),
    width: motionValue(pose.width),
    rotate: motionValue(pose.rotate),
    scale: motionValue(pose.scale),
    opacity: motionValue(pose.opacity),
  };
}

export function poseOf(copy: LandingCopy): LandingPose {
  return {
    x: copy.x.get(),
    y: copy.y.get(),
    width: copy.width.get(),
    rotate: copy.rotate.get(),
    scale: copy.scale.get(),
    opacity: copy.opacity.get(),
  };
}

export function setPose(copy: LandingCopy, pose: LandingPose) {
  copy.x.set(pose.x);
  copy.y.set(pose.y);
  copy.width.set(pose.width);
  copy.rotate.set(pose.rotate);
  copy.scale.set(pose.scale);
  copy.opacity.set(pose.opacity);
}

export function clearLanding() {
  const copies = landingCopies.get();
  if (copies.length === 0) return;
  landingCopies.set([]);
  for (const copy of copies)
    for (const value of [copy.x, copy.y, copy.width, copy.rotate, copy.scale, copy.opacity])
      value.destroy();
}

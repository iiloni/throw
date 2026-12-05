import { describe, expect, it } from 'vitest';
import {
  chase,
  LANDING_STAGGER_MS,
  type LandingPose,
  landingAim,
  landingDelay,
  landingOrder,
  landingPose,
  MAX_LANDING_COPIES,
  MAX_LANDING_DELAY_MS,
  showsIn,
  stackLayer,
} from './landing';

const frame = { x: 300, y: 100, width: 280, height: 500 };
const pose: LandingPose = { x: 40, y: 60, width: 240, rotate: 3, scale: 1, opacity: 1 };

describe('the stack a selection lands from', () => {
  it('draws its first layers fanned behind the lead, and the rest under the last', () => {
    expect(stackLayer(1)).toEqual({ x: 4, y: 5, rotate: 3 });
    expect(stackLayer(2)).toEqual({ x: 8, y: 10, rotate: 6 });
    expect(stackLayer(9)).toEqual(stackLayer(2));
  });

  it('sends each copy a little after the one before it, but never late', () => {
    expect(landingDelay(1)).toBe(0);
    expect(landingDelay(2)).toBe(LANDING_STAGGER_MS);
    expect(landingDelay(40)).toBe(MAX_LANDING_DELAY_MS);
  });

  it('flies the cards on screen first, and no more than a dozen', () => {
    const ids = Array.from({ length: 20 }, (_, index) => `t${index}`);
    const order = landingOrder(ids, (id) => id === 't15' || id === 't3');
    expect(order).toHaveLength(MAX_LANDING_COPIES);
    expect(order.slice(0, 3)).toEqual(['t3', 't15', 't0']);
  });
});

describe('where a landing copy goes', () => {
  it('takes its card’s place when the card is on screen', () => {
    const card = { x: 310, y: 200, width: 260, height: 80 };
    const aim = landingAim({ card, shown: true, frame, home: null });
    expect(aim).toEqual({ kind: 'card', box: card });
    expect(landingPose(aim, pose, 80)).toEqual({
      x: 310,
      y: 200,
      width: 260,
      rotate: 0,
      scale: 1,
      opacity: 1,
    });
  });

  it('heads for the edge of its list and fades when its card landed out of sight', () => {
    const below = { x: 310, y: 1400, width: 260, height: 80 };
    const aim = landingAim({ card: below, shown: false, frame, home: null });
    expect(aim.kind).toBe('edge');
    if (aim.kind !== 'edge') return;
    // Half past the list's foot, the way the card went.
    expect(aim.box.y).toBe(frame.y + frame.height - 40);
    expect(aim.box.x).toBe(310);
    expect(landingPose(aim, pose, 80)).toMatchObject({ opacity: 0, rotate: 0 });

    const above = landingAim({
      card: { ...below, y: -900 },
      shown: false,
      frame,
      home: null,
    });
    expect(above.kind === 'edge' && above.box.y).toBe(frame.y - 40);
  });

  it('shrinks into what stands for its status when it was sent where no card shows', () => {
    const tile = { x: 900, y: 40, width: 120, height: 60 };
    const aim = landingAim({ card: null, shown: false, frame: null, home: tile });
    expect(aim).toEqual({ kind: 'home', box: tile });
    expect(landingPose(aim, pose, 80)).toEqual({
      x: 900 + 60 - 120,
      y: 40 + 30 - 40,
      width: 240,
      rotate: 0,
      scale: 0.2,
      opacity: 0,
    });
  });

  it('fades where it is when it has nowhere to go', () => {
    const aim = landingAim({ card: null, shown: false, frame: null, home: null });
    expect(aim).toEqual({ kind: 'fade' });
    expect(landingPose(aim, pose, 80)).toMatchObject({ x: 40, y: 60, opacity: 0 });
  });

  it('counts a card as on screen only where enough of it shows in its list', () => {
    expect(showsIn({ x: 310, y: 595, width: 260, height: 80 }, frame)).toBe(false);
    expect(showsIn({ x: 310, y: 560, width: 260, height: 80 }, frame)).toBe(true);
    expect(showsIn({ x: 310, y: 200, width: 260, height: 80 }, null)).toBe(false);
  });
});

describe('a copy’s chase', () => {
  it('closes on its pose by the time between frames, and arrives', () => {
    const to = { x: 310, y: 200, width: 260, rotate: 0, scale: 1, opacity: 1 };
    const quick = chase(pose, to, 16).pose;
    const slow = chase(pose, to, 48).pose;
    expect(quick.x).toBeGreaterThan(pose.x);
    expect(slow.x - pose.x).toBeGreaterThan(quick.x - pose.x);
    let current = pose;
    let arrived = false;
    for (let frame = 0; frame < 60 && !arrived; frame++) {
      ({ pose: current, arrived } = chase(current, to, 16));
    }
    expect(arrived).toBe(true);
    expect(Math.abs(current.x - 310)).toBeLessThan(0.75);
    expect(current.rotate).toBeCloseTo(0, 1);
  });
});

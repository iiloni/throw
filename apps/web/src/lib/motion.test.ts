import { frameData, frameSteps, motionValue, spring } from 'motion/react';
import { describe, expect, it } from 'vitest';
import { animateSteadySpring, springs, stopSteady } from './motion';

/** What Motion's frame loop runs in an animation frame, from its first step. */
function paint(timestamp: number, delta = 1000 / 60) {
  frameData.timestamp = timestamp;
  frameData.delta = delta;
  for (const step of ['setup', 'read', 'update', 'preRender', 'render'] as const)
    frameSteps[step].process(frameData);
}

/** What layout projection runs after a React commit, between frames. */
function flushProjection(timestamp: number) {
  frameData.delta = Math.min(1000 / 60, timestamp - frameData.timestamp);
  frameData.timestamp = timestamp;
  frameSteps.update.process(frameData);
  frameSteps.preRender.process(frameData);
  frameSteps.render.process(frameData);
}

describe('animateSteadySpring', () => {
  it('moves on only in painted frames, by at most 40 ms each', () => {
    const { visualDuration, bounce } = springs.smooth;
    const at = (ms: number) => spring({ keyframes: [0, 1], visualDuration, bounce }).next(ms).value;
    const value = motionValue(0);
    void animateSteadySpring(value, 1, springs.smooth);

    paint(1000);
    expect(value.get()).toBeCloseTo(at(1000 / 60), 6);
    // Commits laying out a new board hold the next frame up. None of them is drawn.
    flushProjection(1010);
    flushProjection(1020);
    flushProjection(1030);
    expect(value.get()).toBeCloseTo(at(1000 / 60), 6);
    paint(1200, 1200 - 1030);
    expect(value.get()).toBeCloseTo(at(1000 / 60 + 40), 6);
    paint(1200 + 1000 / 60);
    expect(value.get()).toBeCloseTo(at(2 * (1000 / 60) + 40), 6);
    stopSteady(value);
  });
});

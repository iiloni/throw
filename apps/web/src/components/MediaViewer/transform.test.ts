import { describe, expect, it } from 'vitest';
import { constrain, fittedSize, maxScale, REST, tapScale, zoomAt } from './transform';

const phone = { width: 400, height: 800 };

describe('fittedSize', () => {
  it('fits a large photo, and leaves a small one at its own size', () => {
    expect(fittedSize({ width: 4000, height: 3000 }, phone)).toEqual({ width: 400, height: 300 });
    expect(fittedSize({ width: 40, height: 30 }, phone)).toEqual({ width: 40, height: 30 });
    expect(fittedSize({ width: 0, height: 0 }, phone)).toEqual({ width: 0, height: 0 });
  });
});

describe('a photo of an extreme shape', () => {
  const panorama = { width: 20_000, height: 1000 };
  const fitted = fittedSize(panorama, phone);
  it('zooms past its own size, and to the whole height with a double tap', () => {
    expect(fitted.height).toBe(20);
    const max = maxScale(panorama, fitted);
    expect(max).toBe(100);
    expect(fitted.height * tapScale(fitted, phone, max)).toBe(800);
  });
  it('keeps the usual limits for the others', () => {
    const photo = { width: 1000, height: 750 };
    expect(maxScale(photo, fittedSize(photo, phone))).toBe(8);
    expect(tapScale({ width: 400, height: 790 }, phone, 8)).toBe(2.5);
  });
});

describe('zoomAt and constrain', () => {
  it('keeps the point under the cursor in place, and follows two fingers', () => {
    expect(zoomAt(REST, 2, 8, { x: 50, y: 20 })).toEqual({ scale: 2, x: -50, y: -20 });
    expect(zoomAt(REST, 2, 8, { x: 50, y: 20 }, { x: 60, y: 20 })).toEqual({
      scale: 2,
      x: -40,
      y: -20,
    });
  });
  it('leaves no gap beside a photo that covers the stage, and centres one that does not', () => {
    const fitted = { width: 400, height: 300 };
    expect(constrain({ scale: 2, x: 500, y: 90 }, fitted, phone, 8)).toEqual({
      scale: 2,
      x: 200,
      y: 0,
    });
    expect(constrain({ scale: 20, x: 0, y: 0 }, fitted, phone, 8).scale).toBe(8);
    expect(constrain({ scale: 0.5, x: 9, y: 9 }, fitted, phone, 8)).toEqual(REST);
  });
});

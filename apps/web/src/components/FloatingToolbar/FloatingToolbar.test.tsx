import { render, screen, waitFor } from '@testing-library/react';
import { AnimatePresence } from 'motion/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FloatingToolbar } from './FloatingToolbar';

const reducedMotion = vi.hoisted(() => ({ value: false }));
vi.mock('motion/react', async (original) => ({
  ...(await original<typeof import('motion/react')>()),
  useReducedMotion: () => reducedMotion.value,
}));

const SIZE = 52;
/** Where the toolbar's place in the task is, which moves while the task slides in. */
let place = { left: 0, top: 0 };

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(place.left, place.top, SIZE, SIZE),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  reducedMotion.value = false;
});

type From = 'top' | 'left' | 'right';

const view = (from: From, shown: boolean) => (
  <AnimatePresence>
    {shown && (
      <FloatingToolbar key="toolbar" label="Test" from={from}>
        <button type="button">Press</button>
      </FloatingToolbar>
    )}
  </AnimatePresence>
);

/** Every offset the glass is drawn at, along the axis it slides on, until `settled`. */
async function offsets(from: From, settled: () => boolean) {
  const glass = screen.getByRole('toolbar', { hidden: true }).firstElementChild as HTMLElement;
  const seen: number[] = [];
  const axis = from === 'top' ? 'Y' : 'X';
  await waitFor(
    () => {
      seen.push(
        Number(glass.style.transform.match(`translate${axis}\\((-?[\\d.]+)px\\)`)?.[1] ?? 0),
      );
      expect(settled()).toBe(true);
    },
    { interval: 10, timeout: 3000 },
  );
  return seen;
}

/** Mounts with its place at `opening`, then leaves once the task rests with it at `rest`. */
async function slide(from: From, opening: typeof place, rest: typeof place) {
  place = opening;
  const { rerender } = render(view(from, true));
  const glass = screen.getByRole('toolbar').firstElementChild as HTMLElement;
  const mounted = performance.now();
  const enter = await offsets(
    from,
    () => performance.now() - mounted > 600 && glass.style.transform === 'none',
  );
  place = rest;
  rerender(view(from, false));
  const exit = await offsets(from, () => !glass.isConnected);
  return { enter, exit };
}

const sign = (values: number[]) =>
  Math.sign(values.reduce((far, value) => (Math.abs(value) > Math.abs(far) ? value : far), 0));

describe('FloatingToolbar', () => {
  it('comes in with a task still opening and leaves to the right', async () => {
    const width = window.innerWidth;
    const { enter, exit } = await slide(
      'right',
      { left: width + 300, top: 500 },
      { left: width - 72, top: 500 },
    );
    // Beyond the edge already, it rides in with the task rather than from its left.
    expect(sign(enter)).toBe(0);
    expect(sign(exit)).toBe(1);
    // Just past the window's edge from where it rests, not from where the task was.
    expect(Math.max(...exit)).toBeGreaterThan(SIZE);
    expect(Math.max(...exit)).toBeLessThan(100);
  });

  it.each([
    ['right', { left: 900, top: 500 }, 1],
    ['left', { left: 12, top: 500 }, -1],
    ['top', { left: 200, top: 20 }, -1],
  ] as const)('comes from the %s and leaves to it at rest', async (from, rest, direction) => {
    const { enter, exit } = await slide(from, rest, rest);
    expect(sign(enter)).toBe(direction);
    expect(sign(exit)).toBe(direction);
  });

  it('stays in place with reduced motion', async () => {
    reducedMotion.value = true;
    const rest = { left: 900, top: 500 };
    place = rest;
    const { rerender } = render(view('right', true));
    const glass = screen.getByRole('toolbar').firstElementChild as HTMLElement;
    rerender(view('right', false));
    const exit = await offsets('right', () => !glass.isConnected);
    expect(exit.every((x) => x === 0)).toBe(true);
  });
});

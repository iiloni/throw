import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWidth } from '@/components/Board/DesktopBoard';
import { RAIL_OPEN, RAIL_SHUT, railSlide, useNavRail } from './navRail';

const observed = vi.hoisted(() => ({ resize: (_width: number) => {} }));

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: ResizeObserverCallback) {
        observed.resize = (width) =>
          callback([{ contentRect: { width } } as ResizeObserverEntry], this as ResizeObserver);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  railSlide.set(null);
  vi.unstubAllGlobals();
});

function Measured() {
  const [ref, width] = useWidth();
  return (
    <div ref={ref} data-testid="measured">
      {width}
    </div>
  );
}

function drawnAt(element: HTMLElement, width: number) {
  element.getBoundingClientRect = () => ({ width }) as DOMRect;
}

it('lays a board out once for the width it rests at while the rail springs', () => {
  render(<Measured />);
  const element = screen.getByTestId('measured');
  act(() => observed.resize(1000));
  expect(element).toHaveTextContent('1000');

  // The rail shuts: everything beside it will widen by the difference.
  drawnAt(element, 1000);
  act(() => railSlide.set(RAIL_OPEN - RAIL_SHUT));
  expect(element).toHaveTextContent('1168');
  // Each frame of the spring resizes the board, which takes no notice.
  act(() => observed.resize(1050));
  act(() => observed.resize(1120));
  expect(element).toHaveTextContent('1168');

  // Opened again halfway: the board lays out once more, for the open rail.
  drawnAt(element, 1120);
  act(() => railSlide.set(-120));
  expect(element).toHaveTextContent('1000');

  // At rest it follows the element again, from where it is drawn.
  drawnAt(element, 1000);
  act(() => railSlide.set(null));
  expect(element).toHaveTextContent('1000');
  act(() => observed.resize(990));
  expect(element).toHaveTextContent('990');
});

function railHook(reduced: boolean, element: HTMLElement | null) {
  return renderHook(({ expanded }) => useNavRail({ current: element }, expanded, reduced), {
    initialProps: { expanded: true },
  });
}

it('snaps with reduced motion, telling nothing beside it to wait for a spring', async () => {
  const rail = document.createElement('aside');
  const seen: (number | null)[] = [];
  const stop = railSlide.subscribe(() => seen.push(railSlide.get()));
  const { result, rerender } = railHook(true, rail);
  expect(result.current.open.get()).toBe(1);
  rerender({ expanded: false });
  expect(result.current.width.get()).toBe(RAIL_SHUT);
  // What follows the width catches up on the next frame, as the rail's style does.
  await waitFor(() => expect(result.current.open.get()).toBe(0));
  expect(result.current.slack.get()).toBe(`${RAIL_OPEN - RAIL_SHUT}px`);
  expect(seen).toEqual([]);
  stop();
});

it('springs from the width drawn, and rests once the spring has', async () => {
  const rail = document.createElement('aside');
  drawnAt(rail, RAIL_OPEN);
  const { result, rerender } = railHook(false, rail);
  rerender({ expanded: false });
  expect(railSlide.get()).toBe(RAIL_OPEN - RAIL_SHUT);
  await waitFor(() => expect(railSlide.get()).toBeNull(), { timeout: 3000 });
  expect(result.current.width.get()).toBe(RAIL_SHUT);
});

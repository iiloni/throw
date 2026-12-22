import { act, fireEvent, render, screen } from '@testing-library/react';
import { Reorder } from 'motion/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RAIL_DRAG_THRESHOLD, RAIL_HOLD_MS, RailReorderItem } from './RailReorder';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function Rail({ enabled = true }: { enabled?: boolean }) {
  const list = useRef<HTMLDivElement>(null);
  return (
    <Reorder.Group ref={list} as="div" axis="y" values={['a']} onReorder={() => {}}>
      <RailReorderItem value="a" enabled={enabled} within={list} onDrop={() => {}}>
        Kitchen
      </RailReorderItem>
    </Reorder.Group>
  );
}

const row = () => screen.getByText('Kitchen');
const press = (init: PointerEventInit = {}) =>
  fireEvent.pointerDown(row(), {
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    clientX: 10,
    clientY: 10,
    ...init,
  });
const moveTo = (clientX: number, clientY: number) =>
  fireEvent.pointerMove(window, { pointerId: 1, pointerType: 'mouse', clientX, clientY });
const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));

it('lifts a row only once it has been held, and settles it when let go', () => {
  render(<Rail />);
  press();
  wait(RAIL_HOLD_MS - 10);
  expect(row()).not.toHaveAttribute('data-rail-lifted');
  // A hand that wanders a little still holds.
  moveTo(10 + RAIL_DRAG_THRESHOLD - 1, 10);
  wait(10);
  expect(row()).toHaveAttribute('data-rail-lifted');
  fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse' });
  expect(row()).not.toHaveAttribute('data-rail-lifted');
});

it('never lifts a press that moves away first, or one let go early', () => {
  render(<Rail />);
  press();
  moveTo(10, 10 + RAIL_DRAG_THRESHOLD + 2);
  wait(RAIL_HOLD_MS * 2);
  expect(row()).not.toHaveAttribute('data-rail-lifted');

  press();
  fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse' });
  wait(RAIL_HOLD_MS * 2);
  expect(row()).not.toHaveAttribute('data-rail-lifted');
});

it('leaves touch, other buttons, modified clicks and a lone row alone', () => {
  const { unmount } = render(<Rail />);
  for (const init of [{ pointerType: 'touch' }, { button: 2 }, { ctrlKey: true }]) {
    press(init);
    wait(RAIL_HOLD_MS);
    expect(row()).not.toHaveAttribute('data-rail-lifted');
    fireEvent.pointerUp(window, { pointerId: 1, pointerType: 'mouse' });
  }
  unmount();
  render(<Rail enabled={false} />);
  press();
  wait(RAIL_HOLD_MS);
  expect(row()).not.toHaveAttribute('data-rail-lifted');
});

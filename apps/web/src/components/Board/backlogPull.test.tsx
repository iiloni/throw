import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DrawerLift } from '@/components/Drawer/lift';

const boardState = vi.hoisted(() => ({
  value: { openTaskId: null as string | null, selection: [] as string[] },
}));
const dragState = vi.hoisted(() => ({ held: null as object | null, primed: false }));
vi.mock('./state', () => ({ board: { get: () => boardState.value } }));
vi.mock('./drag', () => ({
  drag: { get: () => dragState.held },
  isPrimed: () => dragState.primed,
}));

import { useBacklogPull } from './backlogPull';
import { atScrollEdge, claims } from './boardPull';

let ready = true;
const lift = {
  connect: vi.fn(),
  ready: () => ready,
  move: vi.fn(),
  end: vi.fn(),
  cancel: vi.fn(),
} satisfies DrawerLift;

beforeEach(() => {
  ready = true;
  boardState.value = { openTaskId: null, selection: [] };
  dragState.held = null;
  dragState.primed = false;
});
afterEach(() => {
  vi.clearAllMocks();
});

function Board({ enabled }: { enabled: boolean }) {
  const surface = useRef<HTMLDivElement>(null);
  useBacklogPull(surface, lift, enabled);
  return (
    <div ref={surface} data-testid="board">
      <div data-testid="column" style={{ overflowY: 'auto' }}>
        <button type="button">Card</button>
      </div>
      <input aria-label="Field" />
    </div>
  );
}

function setup(enabled = true) {
  render(<Board enabled={enabled} />);
  const onPress = vi.fn();
  const card = screen.getByRole('button', { name: 'Card' });
  card.addEventListener('click', onPress);
  return { board: screen.getByTestId('board'), card, onPress };
}

function touch(
  target: Element,
  type: 'start' | 'move' | 'end' | 'cancel',
  x: number,
  y: number,
  time = 0,
) {
  const lifted = type === 'end' || type === 'cancel';
  const touches = lifted ? [] : [{ clientX: x, clientY: y, identifier: 0 }];
  const factory = {
    start: createEvent.touchStart,
    move: createEvent.touchMove,
    end: createEvent.touchEnd,
    cancel: createEvent.touchCancel,
  }[type];
  const event = factory(target, { touches, bubbles: true, cancelable: true });
  Object.defineProperty(event, 'timeStamp', { value: time });
  fireEvent(target, event);
  return event;
}

/** Swipes up by `distance` from y 600, returning whether the move was claimed. */
function swipe(target: Element, distance = 200) {
  touch(target, 'start', 100, 600);
  return touch(target, 'move', 100, 600 - distance, 40).defaultPrevented;
}

/** Makes `element` scroll, `scrollTop` from its top with `room` more below. */
function scrolls(element: HTMLElement, scrollTop: number, room: number) {
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: 400 });
  Object.defineProperty(element, 'scrollHeight', {
    configurable: true,
    value: 400 + scrollTop + room,
  });
  element.scrollTop = scrollTop;
}

describe('claims', () => {
  it('takes a touch only when it sets off clearly along its own way', () => {
    expect(claims('up', 0, -10)).toBe(true);
    expect(claims('up', 7, -10)).toBe(true);
    expect(claims('up', 9, -10)).toBe(false);
    expect(claims('up', 0, 10)).toBe(false);
    expect(claims('down', -7, 10)).toBe(true);
    expect(claims('down', 0, -10)).toBe(false);
    // A sideways pull past the last column, for a sibling gesture.
    expect(claims('left', -10, 7)).toBe(true);
    expect(claims('left', 10, 0)).toBe(false);
    expect(claims('right', 10, -9)).toBe(false);
  });
});

describe('atScrollEdge', () => {
  it('needs every scroller under the finger at that edge', () => {
    const { board } = setup();
    const column = screen.getByTestId('column');
    const card = screen.getByRole('button', { name: 'Card' });
    expect(atScrollEdge(card, board, 'bottom')).toBe(true);
    scrolls(column, 100, 300);
    expect(atScrollEdge(card, board, 'bottom')).toBe(false);
    expect(atScrollEdge(card, board, 'top')).toBe(false);
    scrolls(column, 300, 0);
    expect(atScrollEdge(card, board, 'bottom')).toBe(true);
    scrolls(column, 0, 300);
    expect(atScrollEdge(card, board, 'top')).toBe(true);
  });
});

describe('backlog pull', () => {
  it('lifts the drawer with the finger and lets it go with its speed, without the tap beneath', () => {
    const { card, onPress } = setup();
    expect(swipe(card, 100)).toBe(true);
    expect(lift.move).toHaveBeenLastCalledWith(-100);
    touch(card, 'move', 100, 450, 56);
    // Each move hands on only its own step.
    expect(lift.move).toHaveBeenLastCalledWith(-50);
    touch(card, 'end', 100, 450, 70);
    expect(lift.end).toHaveBeenCalledOnce();
    const [offset, velocity] = lift.end.mock.calls[0]!;
    expect(offset).toBe(-150);
    expect(velocity).toBeCloseTo(-3125);
    fireEvent.click(card);
    expect(onPress).not.toHaveBeenCalled();
    expect(lift.cancel).not.toHaveBeenCalled();
  });

  it('still ends when a render removes what the touch began on', () => {
    const { card } = setup();
    expect(swipe(card, 100)).toBe(true);
    // Sync replaces what was under the finger: its events go to the removed element.
    card.remove();
    touch(card, 'move', 100, 450, 56);
    expect(lift.move).toHaveBeenLastCalledWith(-50);
    touch(card, 'end', 100, 450, 70);
    expect(lift.end).toHaveBeenCalledOnce();
    expect(lift.end.mock.calls[0]![0]).toBe(-150);
  });

  it('handles each event once while what it began on stays', () => {
    const { card } = setup();
    swipe(card, 100);
    touch(card, 'move', 100, 450, 56);
    expect(lift.move).toHaveBeenCalledTimes(2);
    touch(card, 'end', 100, 450, 70);
    expect(lift.end).toHaveBeenCalledOnce();
  });

  it('lets go without speed after the finger stopped', () => {
    const { card } = setup();
    swipe(card);
    touch(card, 'end', 100, 400, 400);
    expect(lift.end).toHaveBeenCalledWith(-200, 0);
  });

  it('leaves column swipes, downward scrolls, held cards and fields alone', () => {
    const { card } = setup();
    touch(card, 'start', 100, 600);
    expect(touch(card, 'move', 220, 560, 40).defaultPrevented).toBe(false);
    touch(card, 'end', 220, 560, 60);

    touch(card, 'start', 100, 400);
    expect(touch(card, 'move', 100, 520, 40).defaultPrevented).toBe(false);
    touch(card, 'end', 100, 520, 60);

    // A still hold is a card's long press.
    touch(card, 'start', 100, 600);
    expect(touch(card, 'move', 100, 400, 400).defaultPrevented).toBe(false);
    touch(card, 'end', 100, 400, 420);

    expect(swipe(screen.getByRole('textbox', { name: 'Field' }))).toBe(false);
    expect(lift.move).not.toHaveBeenCalled();
    expect(lift.end).not.toHaveBeenCalled();
  });

  it('gives the drawer back when a card takes the touch or it is cancelled', () => {
    const { card } = setup();
    swipe(card);
    dragState.primed = true;
    touch(card, 'move', 100, 380, 300);
    expect(lift.cancel).toHaveBeenCalledOnce();
    touch(card, 'end', 100, 380, 320);
    dragState.primed = false;

    swipe(card);
    touch(card, 'cancel', 100, 400, 60);
    expect(lift.cancel).toHaveBeenCalledTimes(2);
    expect(lift.end).not.toHaveBeenCalled();
  });

  it('never takes a scroll over: the column must already rest at its end', () => {
    const { card } = setup();
    const column = screen.getByTestId('column');
    scrolls(column, 100, 300);
    expect(swipe(card)).toBe(false);
    touch(card, 'end', 100, 400, 60);
    scrolls(column, 300, 0);
    expect(swipe(card)).toBe(true);
  });

  it('starts only while the board is free and the drawer rests at its dock', () => {
    const { card } = setup();
    ready = false;
    expect(swipe(card)).toBe(false);
    ready = true;
    boardState.value = { openTaskId: 'task', selection: [] };
    expect(swipe(card)).toBe(false);
    boardState.value = { openTaskId: null, selection: ['task'] };
    expect(swipe(card)).toBe(false);
    boardState.value = { openTaskId: null, selection: [] };
    dragState.held = {};
    expect(swipe(card)).toBe(false);
    dragState.held = null;
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    expect(swipe(card)).toBe(false);
    dialog.remove();
    expect(lift.move).not.toHaveBeenCalled();
    expect(swipe(card)).toBe(true);
  });

  it('does nothing while disabled', () => {
    const { card } = setup(false);
    expect(swipe(card)).toBe(false);
    touch(card, 'end', 100, 400, 60);
    expect(lift.end).not.toHaveBeenCalled();
  });
});

import { createEvent, fireEvent, render, screen } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { haptics } from '@/lib/haptics';

const boardState = vi.hoisted(() => ({
  value: { openTaskId: null as string | null, selection: [] as string[] },
}));
const dragState = vi.hoisted(() => ({ held: null as object | null, primed: false }));
vi.mock('./state', () => ({ board: { get: () => boardState.value } }));
vi.mock('./drag', () => ({
  drag: { get: () => dragState.held },
  isPrimed: () => dragState.primed,
}));
vi.mock('@/lib/haptics', () => ({ haptics: { threshold: vi.fn() } }));

import { damped, type PullCue, RELEASE_DISTANCE } from './boardPull';
import { BACK_EDGE, canPullClosed, MAX_PEEK, restsAtEnd, useClosedPull } from './closedPull';

const WIDTH = 400;
const onOpen = vi.fn();
let cue: PullCue;

beforeEach(() => {
  boardState.value = { openTaskId: null, selection: [] };
  dragState.held = null;
  dragState.primed = false;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: WIDTH });
});
afterEach(() => {
  vi.clearAllMocks();
});

function Board({ enabled }: { enabled: boolean }) {
  const surface = useRef<HTMLDivElement>(null);
  const pager = useRef<HTMLDivElement>(null);
  cue = useClosedPull(surface, pager, { enabled, onOpen });
  return (
    <div ref={surface} data-testid="board">
      <div ref={pager} data-testid="pager">
        <button type="button">Card</button>
      </div>
    </div>
  );
}

/** Lays the pager out as three pages, resting on `page`. */
function pages(pager: HTMLElement, page: number) {
  Object.defineProperty(pager, 'clientWidth', { configurable: true, value: WIDTH });
  Object.defineProperty(pager, 'scrollWidth', { configurable: true, value: WIDTH * 3 });
  pager.scrollLeft = page * WIDTH;
}

function setup(enabled = true) {
  render(<Board enabled={enabled} />);
  const pager = screen.getByTestId('pager');
  pages(pager, 2);
  const onPress = vi.fn();
  const card = screen.getByRole('button', { name: 'Card' });
  card.addEventListener('click', onPress);
  return { pager, card, onPress };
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

/** Pulls left by `distance` from x `from`, returning whether the move was claimed. */
function pull(target: Element, distance: number, from = 300) {
  touch(target, 'start', from, 400);
  return touch(target, 'move', from - distance, 400, 40).defaultPrevented;
}

describe('restsAtEnd and canPullClosed', () => {
  it('needs the pager resting on its last page and a start clear of the back edge', () => {
    const pager = document.createElement('div');
    pages(pager, 1);
    expect(restsAtEnd(pager)).toBe(false);
    // On its way to the end, a fling's snap still settling.
    pager.scrollLeft = WIDTH * 2 - 30;
    expect(restsAtEnd(pager)).toBe(false);
    pages(pager, 2);
    expect(restsAtEnd(pager)).toBe(true);
    expect(canPullClosed(pager, 300)).toBe(true);
    expect(canPullClosed(pager, WIDTH - BACK_EDGE + 1)).toBe(false);
    expect(canPullClosed(null, 300)).toBe(false);
    boardState.value = { openTaskId: 'task', selection: [] };
    expect(canPullClosed(pager, 300)).toBe(false);
  });
});

describe('closed pull', () => {
  it('peeks in with resistance, arms past the release distance and opens on release', () => {
    const { card, onPress } = setup();
    expect(pull(card, 60)).toBe(true);
    expect(cue.travel.get()).toBe(damped(60, MAX_PEEK));
    expect(cue.armed.get()).toBe(false);
    touch(card, 'move', 300 - (RELEASE_DISTANCE + 20), 405, 80);
    expect(cue.armed.get()).toBe(true);
    expect(haptics.threshold).toHaveBeenCalledOnce();
    // The cue stops at its full width however far the finger goes.
    touch(card, 'move', 0, 405, 120);
    expect(cue.travel.get()).toBe(MAX_PEEK);
    expect(haptics.threshold).toHaveBeenCalledOnce();
    touch(card, 'end', 0, 405, 130);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(cue.armed.get()).toBe(false);
    fireEvent.click(card);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('springs back without opening when let go short, or brought back before letting go', () => {
    const { card } = setup();
    pull(card, 60);
    touch(card, 'end', 240, 400, 400);
    expect(onOpen).not.toHaveBeenCalled();
    expect(cue.armed.get()).toBe(false);

    pull(card, 150);
    expect(cue.armed.get()).toBe(true);
    touch(card, 'move', 280, 400, 120);
    expect(cue.armed.get()).toBe(false);
    touch(card, 'end', 280, 400, 130);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('leaves earlier columns to turn their pages, and only takes a pull to the left', () => {
    const { pager, card } = setup();
    pages(pager, 1);
    expect(pull(card, 150)).toBe(false);
    touch(card, 'end', 150, 400, 60);

    pages(pager, 2);
    // Back towards the earlier columns is the pager's.
    touch(card, 'start', 100, 400);
    expect(touch(card, 'move', 250, 400, 40).defaultPrevented).toBe(false);
    touch(card, 'end', 250, 400, 60);
    // Up or down is a scroll, or the backlog's pull.
    touch(card, 'start', 200, 400);
    expect(touch(card, 'move', 180, 200, 40).defaultPrevented).toBe(false);
    touch(card, 'end', 180, 200, 60);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('leaves a swipe in from the right edge to Android’s back gesture', () => {
    const { card } = setup();
    expect(pull(card, 150, WIDTH - 10)).toBe(false);
    touch(card, 'end', WIDTH - 160, 400, 60);
    expect(pull(card, 150, WIDTH - BACK_EDGE - 10)).toBe(true);
  });

  it('gives way to a card held still, a held card or a cancelled touch', () => {
    const { card } = setup();
    // A still hold is a card's long press.
    touch(card, 'start', 300, 400);
    expect(touch(card, 'move', 150, 400, 400).defaultPrevented).toBe(false);
    touch(card, 'end', 150, 400, 420);

    pull(card, 150);
    dragState.primed = true;
    touch(card, 'move', 100, 400, 300);
    expect(cue.armed.get()).toBe(false);
    touch(card, 'end', 100, 400, 320);
    dragState.primed = false;

    dragState.held = { phase: 'dragging' };
    expect(pull(card, 150)).toBe(false);
    touch(card, 'end', 150, 400, 60);
    dragState.held = null;

    pull(card, 150);
    touch(card, 'cancel', 150, 400, 60);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it('starts only while the board is free and enabled', () => {
    const { card } = setup();
    boardState.value = { openTaskId: null, selection: ['a'] };
    expect(pull(card, 150)).toBe(false);
    touch(card, 'end', 150, 400, 60);
    boardState.value = { openTaskId: null, selection: [] };
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.append(dialog);
    expect(pull(card, 150)).toBe(false);
    touch(card, 'end', 150, 400, 60);
    dialog.remove();
    expect(pull(card, 150)).toBe(true);
  });

  it('does nothing while disabled', () => {
    const { card } = setup(false);
    expect(pull(card, 150)).toBe(false);
  });
});

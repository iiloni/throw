import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const cover = vi.hoisted(() => vi.fn(() => false));
vi.mock('@/components/CommandPalette/coverBoard', () => ({ isBoardCovered: cover }));

import type { DragState } from './drag';
import {
  heldBack,
  landingCards,
  MAX_CHANGES,
  planRearrangement,
  RearrangeBoundary,
  type Seen,
  settleRearrangements,
} from './rearrange';

const build = document.createElement('section');
const review = document.createElement('section');
const opened = document.createElement('section');
const lists = new Set<Element>([build, review]);

function seen(key: string, list: Element | null, y: number, extra: Partial<Seen> = {}): Seen {
  return {
    key,
    card: true,
    flow: true,
    list,
    listAt: { x: list === review ? 300 : 0, y: 0 },
    rect: { x: list === review ? 300 : 0, y, width: 280, height: 80 },
    entering: false,
    ...extra,
  };
}

function places(...items: Seen[]) {
  return new Map(items.map((item) => [item.key, item]));
}

const everywhere = { lists, hidden: () => false, shown: () => true };

describe('planRearrangement', () => {
  it('springs a card to its new place in a column, and the neighbours it passes', () => {
    const before = places(seen('a', build, 0), seen('b', build, 92), seen('c', build, 184));
    // c's priority rose above a and b.
    const after = places(seen('c', build, 0), seen('a', build, 92), seen('b', build, 184));
    expect(planRearrangement(before, after, everywhere)).toEqual([
      { kind: 'shift', key: 'c', dx: 0, dy: 184, lead: true },
      { kind: 'shift', key: 'a', dx: 0, dy: -92, lead: false },
      { kind: 'shift', key: 'b', dx: 0, dy: -92, lead: false },
    ]);
  });

  it('flies a card between columns on screen while both columns make way', () => {
    const before = places(seen('a', build, 0), seen('b', build, 92), seen('c', review, 0));
    const after = places(seen('b', build, 0), seen('a', review, 0), seen('c', review, 92));
    const plan = planRearrangement(before, after, everywhere);
    expect(plan).toContainEqual({ kind: 'fly', key: 'a' });
    expect(plan).toContainEqual(expect.objectContaining({ kind: 'shift', key: 'b', dy: 92 }));
    expect(plan).toContainEqual(expect.objectContaining({ kind: 'shift', key: 'c', dy: -92 }));
  });

  it('lets a card go from sight, or arrive into it, when the other end is out of view', () => {
    const before = places(seen('a', build, 0), seen('c', review, 0));
    const after = places(seen('a', review, 0), seen('c', build, 0));
    const shown = (key: string, when: 'before' | 'after') =>
      key === 'a' ? when === 'before' : when === 'after';
    expect(planRearrangement(before, after, { ...everywhere, shown })).toEqual([
      { kind: 'leave', key: 'a' },
      { kind: 'appear', key: 'c' },
    ]);
  });

  it('lets a card go that left the board, and fades in one that arrived from nowhere', () => {
    const before = places(seen('a', build, 0));
    const after = places(seen('b', build, 0));
    expect(planRearrangement(before, after, everywhere)).toEqual([
      { kind: 'appear', key: 'b' },
      { kind: 'leave', key: 'a' },
    ]);
  });

  it('leaves first entries, columns just opened and gallery arrivals to their own motion', () => {
    const after = places(
      seen('entering', build, 0, { entering: true }),
      seen('revealed', opened, 0),
      seen('gallery', build, 0, { flow: false }),
    );
    expect(planRearrangement(new Map(), after, everywhere)).toEqual([]);
  });

  it('leaves a card a task screen opens from or lands in where it rests', () => {
    const before = places(seen('a', build, 0), seen('b', build, 92));
    const after = places(seen('b', build, 0), seen('a', review, 0));
    expect(
      planRearrangement(before, after, { ...everywhere, hidden: (key) => key === 'a' }),
    ).toEqual([{ kind: 'shift', key: 'b', dx: 0, dy: 92, lead: true }]);
  });

  it('only shifts what moves, and never flies or fades what is not a card', () => {
    const header = seen('zone:build:3', build, 0, { card: false });
    const stayed = seen('a', build, 40);
    expect(
      planRearrangement(
        places(header, stayed),
        places({ ...header, list: review, rect: { ...header.rect, y: 20 } }, stayed),
        everywhere,
      ),
    ).toEqual([]);
  });

  it('moves nothing when a whole column is carried along, as by a rail beside it closing', () => {
    const header = seen('zone:build:3', build, 0, { card: false });
    const before = places(header, seen('a', build, 40), seen('b', build, 132));
    const carried = (place: Seen, dx: number, dy: number): Seen => ({
      ...place,
      listAt: { x: place.listAt.x + dx, y: place.listAt.y + dy },
      rect: { ...place.rect, x: place.rect.x + dx, y: place.rect.y + dy },
    });
    for (const [dx, dy] of [
      [-318, 0],
      [0, 24],
    ] as const) {
      const after = new Map([...before].map(([key, place]) => [key, carried(place, dx, dy)]));
      expect(planRearrangement(before, after, everywhere)).toEqual([]);
    }
  });

  it('springs only how far a card moved within its column while the column is carried', () => {
    const before = places(seen('a', build, 0), seen('b', build, 92));
    const moved = (place: Seen, y: number): Seen => ({
      ...place,
      listAt: { x: -318, y: 0 },
      rect: { ...place.rect, x: -318, y },
    });
    const after = places(moved(seen('b', build, 0), 0), moved(seen('a', build, 0), 92));
    expect(planRearrangement(before, after, everywhere)).toEqual([
      { kind: 'shift', key: 'b', dx: 0, dy: 92, lead: true },
      { kind: 'shift', key: 'a', dx: 0, dy: -92, lead: false },
    ]);
  });

  it('flies between columns from where the card was on screen, whatever its columns did', () => {
    const before = places(seen('a', build, 0));
    const after = places({
      ...seen('a', review, 0),
      listAt: { x: -18, y: 0 },
      rect: { x: -18, y: 0, width: 280, height: 80 },
    });
    expect(planRearrangement(before, after, everywhere)).toEqual([{ kind: 'fly', key: 'a' }]);
  });

  it('lets anything past a dozen changes happen at once', () => {
    const before = places(...Array.from({ length: 20 }, (_, i) => seen(`t${i}`, build, i * 92)));
    const plan = planRearrangement(before, new Map(), everywhere);
    expect(plan).toHaveLength(MAX_CHANGES);
  });
});

describe('a held selection landing', () => {
  const held = (ids: string[], phase: DragState['phase']) =>
    ({ ids, phase }) as unknown as DragState;

  it('holds the board still while a card is held, or one card lands', () => {
    expect(heldBack(null)).toBe(false);
    expect(heldBack(held(['a'], 'dragging'))).toBe(true);
    expect(heldBack(held(['a', 'b'], 'dragging'))).toBe(true);
    expect(heldBack(held(['a'], 'landing'))).toBe(true);
    expect(heldBack(held(['a', 'b'], 'landing'))).toBe(false);
    expect(landingCards(held(['a'], 'landing'))).toEqual(new Set());
  });

  it('makes room for the landing cards without moving them, which fly on their own', () => {
    const landing = landingCards(held(['x', 'y'], 'landing'));
    const before = places(seen('a', review, 0), seen('b', review, 92), seen('x', build, 0));
    const after = places(
      seen('x', review, 0),
      seen('y', review, 92),
      seen('a', review, 184),
      seen('b', review, 276),
    );
    const plan = planRearrangement(before, after, {
      ...everywhere,
      hidden: (key) => landing.has(key),
    });
    expect(plan.map((change) => [change.kind, change.key])).toEqual([
      ['shift', 'a'],
      ['shift', 'b'],
    ]);
  });
});

describe('RearrangeBoundary', () => {
  const ROW = 92;

  /** A column whose places are laid out from the top, in the order given. */
  function Column({ order }: { order: string[] }) {
    return (
      <section data-drop-list="">
        {order.map((key) => (
          <div key={key} data-rearrange={key}>
            {key}
          </div>
        ))}
        <RearrangeBoundary />
      </section>
    );
  }

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => ({ matches: false }));
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      const key = this.dataset.rearrange;
      const index = key ? [...(this.parentElement?.children ?? [])].indexOf(this) : 0;
      return { x: 0, y: index * ROW, left: 0, top: index * ROW, width: 280, height: 80 } as DOMRect;
    });
  });

  afterEach(() => {
    settleRearrangements();
    cover.mockReturnValue(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function reorder() {
    const view = render(<Column order={['a', 'b', 'c']} />);
    view.rerender(<Column order={['c', 'a', 'b']} />);
    await act(() => Promise.resolve());
    return [...view.container.querySelectorAll<HTMLElement>('[data-rearrange]')].map(
      (place) => place.style.translate,
    );
  }

  it('springs places to their new order from where they were drawn', async () => {
    const shifted = await reorder();
    expect(shifted.filter(Boolean)).toHaveLength(3);
  });

  it('changes places at once while a drawer page rests over the whole board', async () => {
    cover.mockReturnValue(true);
    const shifted = await reorder();
    expect(shifted.filter(Boolean)).toHaveLength(0);
  });
});

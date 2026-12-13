import { render } from '@testing-library/react';
import { type CSSProperties, useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  blendInsets,
  clipPathOf,
  insetsOf,
  LayoutMorph,
  maskOf,
  REACH,
  railInsets,
  seamFade,
} from './LayoutMorph';

/** Each element's box in a layout jsdom does not draw, by its id. */
function lay(boxes: Record<string, DOMRect>) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    const id = this.id || this.closest('[id]')?.id || '';
    return boxes[id] ?? new DOMRect(0, 0, 400, 600);
  });
}

/** A full layout whose card is half scrolled up out of its column's list, under its header. */
function Scrolled({
  compact,
  rail = false,
  edges = false,
}: {
  compact: boolean;
  rail?: boolean;
  /** Its list fades out at its scrolled ends, as a board's lists do. */
  edges?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root} id="half" className="relative flex">
      {compact ? (
        <div data-compact-board="" id="compact">
          <div id="pager" style={{ overflow: 'hidden' }}>
            <div data-rearrange-card="" id="landed">
              <article data-card-id="task">Compact card</article>
            </div>
          </div>
        </div>
      ) : (
        <div data-board-layout="" id="full">
          {rail && (
            <aside className="board-rail" id="rail">
              Backlog
            </aside>
          )}
          <div className="column-head" id="head">
            Build
          </div>
          <div
            data-slot="scroll-area"
            data-edges={edges ? '' : undefined}
            style={{ '--edge-top': '18px' } as CSSProperties}
          >
            <div data-slot="scroll-area-viewport" id="list" style={{ overflowY: 'auto' }}>
              <div data-rearrange-card="" id="card">
                <article data-card-id="task">Full card</article>
              </div>
            </div>
          </div>
        </div>
      )}
      <LayoutMorph root={root} compact={compact} reduced={false} />
    </div>
  );
}

function Half({ compact, reduced }: { compact: boolean; reduced: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root} className="relative flex">
      {compact ? (
        <div data-compact-board="" id="compact">
          <div data-rearrange-card="">
            <article data-card-id="task">Compact card</article>
          </div>
        </div>
      ) : (
        <div data-board-layout="" id="full">
          <div data-rearrange-card="">
            <article data-card-id="task">Full card</article>
          </div>
        </div>
      )}
      <LayoutMorph root={root} compact={compact} reduced={reduced} />
    </div>
  );
}

describe('LayoutMorph', () => {
  afterEach(() => vi.restoreAllMocks());

  it('draws the layout going in a layer of still copies as the layout changes', () => {
    // jsdom lays nothing out: every element stands in the same box, so the card is on screen.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(0, 0, 200, 100),
    );
    const { container, rerender } = render(<Half compact={false} reduced={false} />);
    expect(container.querySelector('[data-layout-morph]')).toBeNull();
    rerender(<Half compact reduced={false} />);
    const layer = container.querySelector('[data-layout-morph]');
    expect(layer).not.toBeNull();
    expect(layer?.textContent).toContain('Full card');
    // Nothing in it is the board: no ids, cards or layouts for anything to find.
    expect(layer?.querySelector('[id], [data-card-id], [data-board-layout]')).toBeNull();
    expect(layer?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps a partly scrolled card cut off at its list as it is copied over the headers', () => {
    lay({
      half: new DOMRect(0, 0, 400, 600),
      full: new DOMRect(0, 0, 400, 600),
      head: new DOMRect(0, 0, 400, 48),
      list: new DOMRect(0, 48, 400, 552),
      // Its top 40 px are scrolled up under the header, out of the list.
      card: new DOMRect(16, 8, 368, 100),
    });
    const { container, rerender } = render(<Scrolled compact={false} />);
    rerender(<Scrolled compact />);
    const copy = [...container.querySelectorAll<HTMLElement>('[data-layout-morph] > div')].find(
      (holder) => holder.textContent === 'Full card',
    );
    // Cut at the list's top. Its other sides keep room for its shadow, as far as the list's
    // own sides, which cut it there too.
    expect(copy?.style.clipPath).toBe(
      clipPathOf({ top: 40, right: -16, bottom: -REACH, left: -16 }),
    );
  });

  it('fades the copy in from its cut as its list fades its scrolled end', () => {
    lay({
      half: new DOMRect(0, 0, 400, 600),
      full: new DOMRect(0, 0, 400, 600),
      head: new DOMRect(0, 0, 400, 48),
      list: new DOMRect(0, 48, 400, 552),
      card: new DOMRect(16, 8, 368, 100),
    });
    const { container, rerender } = render(<Scrolled compact={false} edges />);
    rerender(<Scrolled compact edges />);
    const copy = [...container.querySelectorAll<HTMLElement>('[data-layout-morph] > div')].find(
      (holder) => holder.textContent === 'Full card',
    );
    const insets = { top: 40, right: -16, bottom: -REACH, left: -16 };
    expect(copy?.style.clipPath).toBe(clipPathOf(insets));
    // Only the cut end fades, over as much as the list's own fade.
    expect(copy?.style.maskImage).toBe(
      maskOf({ insets, fades: { top: 18, right: 0, bottom: 0, left: 0 } }),
    );
  });

  it('keeps a card scrolled under a rail lying over the columns cut off at its edge', () => {
    lay({
      half: new DOMRect(0, 0, 400, 600),
      full: new DOMRect(0, 0, 400, 600),
      rail: new DOMRect(0, 0, 120, 600),
      head: new DOMRect(0, 0, 400, 48),
      list: new DOMRect(0, 48, 400, 552),
      // Scrolled sideways, its first 20 px lie under the rail.
      card: new DOMRect(100, 100, 200, 100),
    });
    const { container, rerender } = render(<Scrolled compact={false} rail />);
    rerender(<Scrolled compact rail />);
    const copy = [...container.querySelectorAll<HTMLElement>('[data-layout-morph] > div')].find(
      (holder) => holder.textContent === 'Full card',
    );
    expect(copy?.style.clipPath).toBe(
      clipPathOf({ top: -REACH, right: -REACH, bottom: -REACH, left: 20 }),
    );
  });

  it('reads what cuts a card off as insets from its box, and blends between two', () => {
    const box = { x: 100, y: 100, width: 200, height: 80 };
    expect(insetsOf(box, { x: 100, y: 130, width: 180, height: 70 })).toEqual({
      top: 30,
      right: 20,
      bottom: -20,
      left: 0,
    });
    const from = { top: 40, right: -REACH, bottom: -REACH, left: -REACH };
    const to = { top: -REACH, right: -REACH, bottom: 12, left: -REACH };
    expect(blendInsets(from, to, 0)).toEqual(from);
    expect(blendInsets(from, to, 1)).toEqual(to);
    expect(blendInsets(from, to, 0.5)).toEqual({
      top: 4,
      right: -REACH,
      bottom: -10,
      left: -REACH,
    });
  });

  it('draws a fade from a cut side over the reach a copy is laid in, and none uncut', () => {
    const insets = { top: 40, right: -REACH, bottom: -REACH, left: -REACH };
    expect(maskOf({ insets, fades: { top: 0, right: 0, bottom: 0, left: 0 } })).toBe('none');
    expect(maskOf({ insets, fades: { top: 18, right: 0, bottom: 0, left: 0 } })).toBe(
      `linear-gradient(to bottom, #0000 ${REACH + 40}px, #000 ${REACH + 58}px, #000 calc(100% - 0px), #0000 calc(100% - 0px)), ` +
        'linear-gradient(to right, #0000 0px, #000 0px, #000 calc(100% - 0px), #0000 calc(100% - 0px))',
    );
  });

  it('switches in place with reduced motion', () => {
    const { container, rerender } = render(<Half compact={false} reduced />);
    rerender(<Half compact reduced />);
    expect(container.querySelector('[data-layout-morph]')).toBeNull();
    expect(container.querySelector('#compact')).not.toBeNull();
  });
});

describe("the board's sides", () => {
  afterEach(() => vi.restoreAllMocks());

  /** A board row: a backlog rail, the columns' scroller with its side fades, a closed rail. */
  function row(more: { left?: boolean; right?: boolean }) {
    const { container } = render(
      <div data-board-row="">
        <aside id="start" className="board-rail" data-side="start" />
        <div data-board-layout="">
          <div
            id="seam"
            data-slot="scroll-area"
            data-seam=""
            data-more-left={more.left ? '' : undefined}
            data-more-right={more.right ? '' : undefined}
          >
            <div data-slot="scroll-area-viewport" />
            <span id="fade-left" data-side-fade="left" />
            <span id="fade-right" data-side-fade="right" />
          </div>
        </div>
        <aside id="end" className="board-rail" data-side="end" />
      </div>,
    );
    return container.querySelector<HTMLElement>('#seam')!;
  }

  const viewport = { x: 100, y: 0, width: 600, height: 600 };

  it('fades only the sides with more past them, as wide as their scrims', () => {
    lay({
      'fade-left': new DOMRect(100, 0, 16, 600),
      'fade-right': new DOMRect(684, 0, 16, 600),
    });
    const area = row({ left: true });
    expect(seamFade(area, 'left')).toBe(16);
    expect(seamFade(area, 'right')).toBe(0);
  });

  it('ends at a sticky rail lying over the scroller, and not at one laid out beside it', () => {
    lay({
      start: new DOMRect(40, 0, 120, 600),
      end: new DOMRect(700, 0, 56, 600),
    });
    expect(railInsets(row({}), viewport)).toEqual({ left: 60, right: 0 });
  });

  it('takes nothing from a rail drawn nowhere', () => {
    lay({ start: new DOMRect(0, 0, 0, 0), end: new DOMRect(0, 0, 0, 0) });
    expect(railInsets(row({}), viewport)).toEqual({ left: 0, right: 0 });
  });
});

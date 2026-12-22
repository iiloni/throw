import { render, screen } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Status } from './model';
import { useColumnPager } from './useColumnPager';

vi.mock('./drag', () => ({ drag: { get: () => null }, pageStride: () => 100 }));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn() } }));

const scrolls = vi.fn();
beforeEach(() => {
  scrolls.mockReset();
  HTMLElement.prototype.scrollTo = function (
    this: HTMLElement,
    options?: ScrollToOptions | number,
  ) {
    scrolls(options);
    if (typeof options === 'object' && options.left !== undefined) this.scrollLeft = options.left;
  } as typeof HTMLElement.prototype.scrollTo;
});

const status = (id: string): Status => ({ id, category: 'active' }) as Status;
const never = () => false;

function Pager({ statuses, start }: { statuses: Status[]; start: string | null }) {
  const { pagerRef, pages, page } = useColumnPager(
    statuses,
    { isCollapsed: never, setCollapsed: () => {} },
    start,
  );
  return (
    <div ref={pagerRef} data-testid="pager">
      {pages.map(({ id }) => (
        <section key={id} data-page="" />
      ))}
      <output>{page}</output>
    </div>
  );
}

it('opens on its start column when it mounts with its columns', () => {
  render(<Pager statuses={[status('ideas'), status('doing')]} start="doing" />);
  expect(screen.getByTestId('pager').scrollLeft).toBe(100);
});

it('opens on its start column once columns arrive after it mounted without them', () => {
  // A cold start can draw the board for a frame before its statuses are in.
  const { rerender } = render(<Pager statuses={[]} start={null} />);
  rerender(<Pager statuses={[status('ideas'), status('doing'), status('done')]} start="doing" />);
  expect(screen.getByTestId('pager').scrollLeft).toBe(100);
  expect(screen.getByRole('status').textContent).toBe('1');
  // Later changes keep the column on screen rather than opening again.
  rerender(
    <Pager
      statuses={[status('later'), status('ideas'), status('doing'), status('done')]}
      start="later"
    />,
  );
  expect(screen.getByTestId('pager').scrollLeft).toBe(200);
});

import { act, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** The observer the queue makes, which a test tells what is in view. */
let reportView: ((target: Element, inView: boolean) => void) | null = null;

class FakeIntersectionObserver {
  private readonly targets = new Set<Element>();
  constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void) {
    reportView = (target, inView) => {
      if (this.targets.has(target)) callback([{ target, isIntersecting: inView }]);
    };
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
}

let useEditorTurn: typeof import('./editorTurns').useEditorTurn;

beforeEach(async () => {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
  });
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  vi.resetModules();
  ({ useEditorTurn } = await import('./editorTurns'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  reportView = null;
});

function Text({ name, wanted = true }: { name: string; wanted?: boolean }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const given = useEditorTurn(element, wanted);
  return (
    <div ref={setElement} data-testid={name}>
      {given ? `${name}: editor` : `${name}: preview`}
    </div>
  );
}

const editors = () => screen.queryAllByText(/: editor$/).map((element) => element.textContent);

/** One turn: two painted frames (`afterPaint`), then the idle slice it waits for. */
async function nextTurn() {
  await act(async () => {
    vi.advanceTimersToNextFrame();
    vi.advanceTimersToNextFrame();
    await vi.advanceTimersByTimeAsync(1);
  });
}

it('gives waiting text its editor one turn at a time, never all in one commit', async () => {
  render(
    <>
      <Text name="first" />
      <Text name="second" />
      <Text name="third" />
    </>,
  );
  expect(editors()).toEqual([]);
  await nextTurn();
  expect(editors()).toHaveLength(1);
  await nextTurn();
  expect(editors()).toHaveLength(2);
  await nextTurn();
  expect(editors()).toHaveLength(3);
});

it('gives text in view its turn before text out of view', async () => {
  render(
    <>
      <Text name="above" />
      <Text name="middle" />
      <Text name="latest" />
    </>,
  );
  // The thread opens at its end: only its latest comment is in view.
  act(() => reportView?.(screen.getByTestId('latest'), true));
  await nextTurn();
  expect(editors()).toEqual(['latest: editor']);
});

it('never holds back text that does not wait, and leaves a turn behind when text goes', async () => {
  const { rerender } = render(
    <>
      <Text name="editable" wanted={false} />
      <Text name="leaving" />
      <Text name="staying" />
    </>,
  );
  rerender(
    <>
      <Text name="editable" wanted={false} />
      <Text name="staying" />
    </>,
  );
  await nextTurn();
  expect(editors()).toEqual(['staying: editor']);
  await nextTurn();
  // Not waiting, so never queued: it shows whatever its owner draws without a turn.
  expect(screen.getByText('editable: preview')).toBeInTheDocument();
});

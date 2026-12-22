import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  END_FAR,
  ScrollToBottom,
  scrollToward,
  useScrollEdges,
  useScrollToBottom,
} from './ScrollToBottom';

vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    disconnect() {}
  },
);

const reducedMotion = vi.hoisted(() => ({ value: false }));
vi.mock('motion/react', async (original) => ({
  ...(await original<typeof import('motion/react')>()),
  useReducedMotion: () => reducedMotion.value,
}));

describe('ScrollToBottom', () => {
  it('appears while the task offers a jump and keeps the editor focused', () => {
    const { rerender } = render(
      <TooltipProvider>
        <ScrollToBottom onJump={null} />
      </TooltipProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).not.toBeInTheDocument();

    const jump = vi.fn();
    rerender(
      <TooltipProvider>
        <ScrollToBottom onJump={jump} />
      </TooltipProvider>,
    );
    const button = screen.getByRole('button', { name: 'Scroll to bottom' });
    const pointer = new PointerEvent('pointerdown', { bubbles: true, cancelable: true });
    fireEvent(button, pointer);
    expect(pointer.defaultPrevented).toBe(true);
    fireEvent.click(button);
    expect(jump).toHaveBeenCalledOnce();
  });

  it('steps aside while hidden', () => {
    render(
      <TooltipProvider>
        <ScrollToBottom onJump={vi.fn()} hidden />
      </TooltipProvider>,
    );
    expect(screen.queryByRole('button', { name: 'Scroll to bottom' })).not.toBeInTheDocument();
  });
});

function scroller({ height, client, top }: { height: number; client: number; top: number }) {
  const element = document.createElement('div');
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: height });
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: client });
  element.scrollTop = top;
  return element;
}

describe('useScrollToBottom', () => {
  afterEach(() => {
    reducedMotion.value = false;
  });

  it('offers the jump only while the end is well out of view', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() => useScrollToBottom(element));
    expect(result.current).toBeTypeOf('function');

    act(() => {
      element.scrollTop = 2000 - 500 - END_FAR;
      element.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toBeNull();

    act(() => {
      element.scrollTop = 2000 - 500 - END_FAR - 1;
      element.dispatchEvent(new Event('scroll'));
    });
    act(() => result.current?.());
    await waitFor(() => expect(element.scrollTop).toBe(1500));
  });

  it('lands at the end as it stands, though the content grew on the way', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() => useScrollToBottom(element));
    act(() => result.current?.());
    Object.defineProperty(element, 'scrollHeight', { configurable: true, value: 2600 });
    await waitFor(() => expect(element.scrollTop).toBe(2100));
  });

  it('lets the reader’s own scroll stop it', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() => useScrollToBottom(element));
    act(() => result.current?.());
    element.dispatchEvent(new Event('wheel'));
    const stopped = element.scrollTop;
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(element.scrollTop).toBe(stopped);
  });

  it('jumps at once with reduced motion', () => {
    reducedMotion.value = true;
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() => useScrollToBottom(element));
    act(() => result.current?.());
    expect(element.scrollTop).toBe(2000);
  });

  it('offers nothing without a scroller', () => {
    const { result } = renderHook(() => useScrollToBottom(null));
    expect(result.current).toBeNull();
  });
});

describe('scrollToward', () => {
  it('keeps to a goal that moves after it has arrived, until it holds still', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    let goal = 800;
    scrollToward(element, () => goal, { follow: true });
    await waitFor(() => expect(element.scrollTop).toBe(800));
    // A card still laying out below: the goal moves on after the spring has landed.
    goal = 900;
    await waitFor(() => expect(element.scrollTop).toBe(900));
  });

  it('lands in place and follows without a spring when instant', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    let goal = 600;
    scrollToward(element, () => goal, { follow: true, instant: true });
    expect(element.scrollTop).toBe(600);
    goal = 650;
    await waitFor(() => expect(element.scrollTop).toBe(650));
  });

  it('keeps following until `until` holds, then settles', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    let ready = false;
    const settled = vi.fn();
    scrollToward(element, () => 600, {
      follow: true,
      instant: true,
      until: () => ready,
      onSettle: settled,
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(settled).not.toHaveBeenCalled();
    ready = true;
    await waitFor(() => expect(settled).toHaveBeenCalledOnce());
  });

  it('lets the reader’s own scroll stop it while it follows', async () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    let goal = 600;
    scrollToward(element, () => goal, { follow: true, instant: true });
    element.dispatchEvent(new Event('touchstart'));
    goal = 700;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(element.scrollTop).toBe(600);
  });
});

describe('useScrollEdges', () => {
  it('follows content scrolled out at the top and bottom', () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() => useScrollEdges(element));
    expect(result.current).toEqual({ top: false, bottom: true, far: true });

    act(() => {
      element.scrollTop = 1400;
      element.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toEqual({ top: true, bottom: true, far: false });

    act(() => {
      element.scrollTop = 1500;
      element.dispatchEvent(new Event('scroll'));
    });
    expect(result.current).toEqual({ top: true, bottom: false, far: false });
  });

  it('shares edges already followed with the jump', () => {
    const element = scroller({ height: 2000, client: 500, top: 0 });
    const { result } = renderHook(() =>
      useScrollToBottom(element, { top: false, bottom: false, far: false }),
    );
    expect(result.current).toBeNull();
  });

  it('has no edges without a scroller', () => {
    const { result } = renderHook(() => useScrollEdges(null));
    expect(result.current).toEqual({ top: false, bottom: false, far: false });
  });
});

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createStore } from '@/lib/store';

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));
vi.mock('sonner', () => ({ toast: mocks.toast }));
vi.mock('@/lib/incomingShares', () => ({ waitingShares: createStore<readonly object[]>([]) }));

import { type OpenedFile, openedFile } from '@/components/MediaViewer/viewer';
import { waitingShares } from '@/lib/incomingShares';
import { useShareCapture } from './useShareCapture';

const share = (id: string) => ({ id, title: id, notes: '' });
const first = share('first');
const second = share('second');
const idle = { ready: true, hasProjects: true, isBusy: false };

beforeEach(() => {
  vi.useFakeTimers();
  mocks.toast.mockReset();
  waitingShares.set([]);
  openedFile.set(null);
});
afterEach(() => vi.useRealTimers());

function setup(initial = idle) {
  const open = vi.fn();
  const hook = renderHook((props: typeof idle) => useShareCapture({ ...props, open }), {
    initialProps: initial,
  });
  return { ...hook, open, pass: (ms: number) => act(() => vi.advanceTimersByTime(ms)) };
}

it('waits for the app, and for what is being written', () => {
  waitingShares.set([first]);
  const { open, pass, rerender } = setup({ ...idle, ready: false });
  pass(5000);
  rerender({ ...idle, isBusy: true });
  pass(5000);
  rerender(idle);
  pass(100);
  expect(open).not.toHaveBeenCalled();
  pass(1000);
  expect(open).toHaveBeenCalledExactlyOnceWith(first);
});

it('opens the next share once the window of the last one has gone', () => {
  const { open, pass, rerender } = setup();
  act(() => waitingShares.set([first, second]));
  pass(0);
  rerender({ ...idle, isBusy: true });
  pass(5000);
  expect(open).toHaveBeenCalledOnce();
  act(() => waitingShares.set([second]));
  rerender(idle);
  pass(100);
  expect(open).toHaveBeenCalledOnce();
  pass(1000);
  expect(open).toHaveBeenLastCalledWith(second);
});

it('says once that a share needs a project, and opens it when there is one', () => {
  waitingShares.set([first]);
  const { open, pass, rerender } = setup({ ...idle, hasProjects: false });
  rerender({ ...idle, hasProjects: false, isBusy: true });
  rerender({ ...idle, hasProjects: false });
  pass(1000);
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
  rerender(idle);
  pass(1000);
  expect(open).toHaveBeenCalledWith(first);
});

it('closes a photo on the whole screen, and opens once that has gone', () => {
  const { open, pass } = setup();
  openedFile.set({} as OpenedFile);
  act(() => waitingShares.set([first]));
  expect(openedFile.get()).toBeNull();
  pass(100);
  expect(open).not.toHaveBeenCalled();
  pass(1000);
  expect(open).toHaveBeenCalledExactlyOnceWith(first);
});

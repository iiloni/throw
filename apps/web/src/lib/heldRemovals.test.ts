import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.test' }));
const { forgetHeldRemovals, HeldRemovals, heldRemovalIds } = await import('./heldRemovals');

function tab(here: boolean | null = true) {
  const state = { here, isHeld: false };
  const remove = vi.fn(async () => {});
  const onSettled = vi.fn();
  const held = new HeldRemovals({
    userId: 'me',
    remove,
    isHere: () => state.here,
    isHeld: () => state.isHeld,
    onSettled,
  });
  return { held, remove, onSettled, state };
}

let stops: (() => void)[] = [];
const watch = ({ held }: { held: InstanceType<typeof HeldRemovals> }) => stops.push(held.watch());

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
  vi.useRealTimers();
});

it('removes nothing until Undo is over, and then once', async () => {
  const one = tab();
  one.held.hold('a');
  expect(one.held.has('a')).toBe(true);
  expect(heldRemovalIds('me')).toEqual(['a']);
  expect(one.remove).not.toHaveBeenCalled();
  await Promise.all([one.held.settle('a'), one.held.settle('a')]);
  expect(one.remove).toHaveBeenCalledTimes(1);
  expect(one.held.has('a')).toBe(false);
  expect(one.onSettled).toHaveBeenCalledWith('a');
});

it('brings a file back', async () => {
  const one = tab();
  one.held.hold('a');
  expect(one.held.undo('a')).toBe(true);
  await one.held.settle('a');
  expect(one.remove).not.toHaveBeenCalled();
  expect(one.held.undo('a')).toBe(false);
});

it('is made by the next page when the one that offered Undo has gone', async () => {
  tab().held.hold('a');
  const next = tab();
  watch(next);
  expect(next.held.has('a')).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  // The page that offers Undo comes first.
  expect(next.remove).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5000);
  expect(next.remove).toHaveBeenCalledWith('a');
  expect(heldRemovalIds('me')).toEqual([]);
});

it('is kept while the account is signing out, for if it stays', async () => {
  const one = tab();
  watch(one);
  one.held.hold('a');
  one.state.isHeld = true;
  await one.held.settle('a');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(one.remove).not.toHaveBeenCalled();
  expect(heldRemovalIds('me')).toEqual(['a']);
  one.state.isHeld = false;
  // It begins only as the removal is made.
  one.remove.mockImplementationOnce(async () => {
    one.state.isHeld = true;
    throw new Error('This account is signing out.');
  });
  one.held.check();
  await vi.advanceTimersByTimeAsync(0);
  expect(heldRemovalIds('me')).toEqual(['a']);
  expect(one.onSettled).not.toHaveBeenCalled();
  one.state.isHeld = false;
  one.held.check();
  await vi.advanceTimersByTimeAsync(0);
  expect(one.remove).toHaveBeenCalledTimes(2);
  expect(heldRemovalIds('me')).toEqual([]);
});

it('waits for a row that may still be on its way, and drops one for a file that is gone', async () => {
  tab().held.hold('a');
  await vi.advanceTimersByTimeAsync(60_000);
  const next = tab(null);
  watch(next);
  await vi.advanceTimersByTimeAsync(0);
  expect(next.held.has('a')).toBe(true);
  next.state.here = false;
  next.held.check();
  await vi.advanceTimersByTimeAsync(0);
  expect(next.remove).not.toHaveBeenCalled();
  expect(next.held.has('a')).toBe(false);
});

it('shows a file again that could not be removed', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const one = tab();
  one.remove.mockRejectedValue(new Error('No.'));
  one.held.hold('a');
  await one.held.settle('a');
  expect(one.held.has('a')).toBe(false);
});

it('keeps a clock that was set back from holding it for longer', async () => {
  tab().held.hold('a');
  vi.setSystemTime(Date.now() - 3_600_000);
  const next = tab();
  watch(next);
  await vi.advanceTimersByTimeAsync(0);
  expect(next.remove).toHaveBeenCalledTimes(1);
});

it('is forgotten with the account', () => {
  tab().held.hold('a');
  forgetHeldRemovals('me');
  expect(heldRemovalIds('me')).toEqual([]);
});

it('takes no new removal while the account is signing out', () => {
  const one = tab();
  one.state.isHeld = true;
  expect(() => one.held.hold('a')).toThrow('signing out');
  expect(heldRemovalIds('me')).toEqual([]);
});

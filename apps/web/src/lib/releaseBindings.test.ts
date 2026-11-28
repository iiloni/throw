import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ set: vi.fn(), awaited: [] as number[] }));
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: { setGithubReleaseBinding: fake.set },
}));
vi.mock('./collections', () => ({
  awaitReleaseBindingsTxid: async (txid: number) => {
    fake.awaited.push(txid);
    return true;
  },
}));

const { ApiError } = await import('./api');
const { CompatibilityError } = await import('./compatibility');
const { setReleaseBinding, useShownReleaseBindings } = await import('./releaseBindings');

let count = 0;
let taskId: string;
beforeEach(() => {
  count += 1;
  taskId = `t${count}`;
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  fake.awaited.length = 0;
});
const none: { taskId: string; releaseId: string }[] = [];

it('shows a change at once and gives way to the stream once it has synced', async () => {
  vi.useFakeTimers();
  fake.set.mockResolvedValueOnce({ bound: true, txid: 7 });
  const hook = renderHook(() => useShownReleaseBindings(taskId, none));
  await act(async () => setReleaseBinding('p', 'r', taskId, true));
  expect(fake.awaited).toEqual([7]);
  expect(hook.result.current).toMatchObject([{ taskId, releaseId: 'r' }]);
  act(() => void vi.advanceTimersByTime(10_000));
  expect(hook.result.current).toBe(none);
});

it('leaves other tasks’ bindings alone and hides one being removed', async () => {
  fake.set.mockResolvedValueOnce({ bound: false, txid: null });
  const rows = [
    { taskId, releaseId: 'a' },
    { taskId, releaseId: 'b' },
  ];
  const own = renderHook(() => useShownReleaseBindings(taskId, rows));
  const other = renderHook(() => useShownReleaseBindings('other', rows));
  await act(async () => setReleaseBinding('p', 'a', taskId, false));
  expect(own.result.current).toEqual([rows[1]]);
  expect(other.result.current).toBe(rows);
});

it('sends quick changes of mind in order, and the last one stands when the first fails', async () => {
  let refuse: (error: unknown) => void = () => {};
  fake.set.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
  fake.set.mockResolvedValueOnce({ bound: false, txid: null });
  const rows = [{ taskId, releaseId: 'r' }];
  const hook = renderHook(() => useShownReleaseBindings(taskId, rows));
  let first: Promise<void> = Promise.resolve();
  let second: Promise<void> = Promise.resolve();
  act(() => {
    first = setReleaseBinding('p', 'r', taskId, true);
    second = setReleaseBinding('p', 'r', taskId, false);
  });
  const failed = expect(first).rejects.toThrow('The release could not be added. Try again.');
  await waitFor(() => expect(fake.set).toHaveBeenCalledTimes(1));
  await act(async () => {
    refuse(new ApiError(500, 'down'));
    await failed;
    await second;
  });
  expect(fake.set).toHaveBeenLastCalledWith('p', 'r', taskId, false);
  expect(hook.result.current).toEqual([]);
});

it('words refusals', async () => {
  const refused = async (error: unknown) => {
    fake.set.mockRejectedValueOnce(error);
    return setReleaseBinding('p', 'r', taskId, false).catch((caught: Error) => caught.message);
  };
  expect(await refused(new ApiError(404, 'gone'))).toMatch(/can no longer be changed/);
  expect(await refused(new ApiError(500, 'down'))).toMatch(/could not be removed/);
  expect(await refused(new TypeError('Failed to fetch'))).toMatch(/Could not reach the server/);
  expect(await refused(new CompatibilityError('server-too-old'))).toMatch(/no GitHub releases/);
  expect(await refused(new CompatibilityError('client-too-old'))).toMatch(/Update Throw/);
});

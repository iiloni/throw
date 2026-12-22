import { afterEach, expect, it, vi } from 'vitest';
import { startLinkPreviewWorker } from './index';

const query = vi.hoisted(() => vi.fn<() => Promise<{ url: string }[]>>());
vi.mock('../db/client', () => ({
  db: { selectDistinct: () => ({ from: () => ({ where: () => ({ limit: query }) }) }) },
  sql: { listen: async () => ({ unlisten: async () => {} }) },
}));
vi.mock('../env', () => ({ env: { LINK_PREVIEWS: true } }));

afterEach(() => {
  vi.useRealTimers();
  query.mockReset();
});

it('rescans immediately after a wake during a query and stays busy through the rescan', async () => {
  vi.useFakeTimers();
  let finishQuery!: () => void;
  query.mockImplementation(
    () =>
      new Promise((resolve) => {
        finishQuery = () => resolve([]);
      }),
  );
  const worker = startLinkPreviewWorker({ paused: () => false });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(1);
    const settled = vi.fn();
    void worker.idle().then(settled);

    // The first query's snapshot predates the commit. Finish it before any timer can fire.
    worker.wake();
    worker.wake();
    finishQuery();
    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(settled).not.toHaveBeenCalled();

    finishQuery();
    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    expect(settled).toHaveBeenCalledOnce();
  } finally {
    await worker.stop();
  }
});

it('releases idle waiters when stop cancels the queued startup scan', async () => {
  vi.useFakeTimers();
  const worker = startLinkPreviewWorker({ paused: () => false });
  const settled = vi.fn();
  void worker.idle().then(settled);
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  await worker.stop();
  expect(settled).toHaveBeenCalledOnce();
  expect(query).not.toHaveBeenCalled();
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { FinishedWrites, finishedWrites } from './finishedWrites';

const locks = new Set<string>();
const withLocks = {
  request: (name: string, callback: () => Promise<void>) => {
    locks.add(name);
    return callback().finally(() => locks.delete(name));
  },
  query: async () => ({ held: [...locks, 'another'].map((name) => ({ name })) }),
};
const useLocks = (value: object | undefined) =>
  Object.defineProperty(navigator, 'locks', { configurable: true, value });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  locks.clear();
});
afterEach(() => {
  useLocks(undefined);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Save = ConstructorParameters<typeof FinishedWrites>[1]['save'];

/** An outbox that can do nothing until it `removes`, and `stores`. */
function open(outbox: string, { works = false } = {}) {
  const device = {
    removes: works,
    stores: works,
    removed: [] as string[],
    stored: [] as string[],
    kept: {} as Record<string, string>,
    save: vi.fn<Save>(async (done, changed, records) => {
      if (done.length > 0 && !device.removes) throw new DOMException('Lost', 'UnknownError');
      if (changed.size + records.size > 0 && !device.stores)
        throw new DOMException('Full', 'QuotaExceededError');
      device.removed.push(...done);
      device.stored.push(...changed);
      Object.assign(device.kept, Object.fromEntries(records));
    }),
    leaving: false,
    isLeaving: () => device.leaving,
    stays: Promise.resolve(),
    untilStays: () => device.stays,
  };
  const work = () => {
    device.removes = true;
    device.stores = true;
  };
  return { device, work, finished: new FinishedWrites(outbox, device) };
}

it.each([
  ['with Web Locks', withLocks],
  ['without them', undefined],
])('names what is done and still stored, in its own outbox only, %s', async (_, available) => {
  useLocks(available);
  const { device, work, finished } = open('mine');
  open('other');
  await finished.finish(['1']);
  await finished.finish(['2']);
  expect(await finishedWrites('mine')).toEqual(new Set(['1', '2']));
  expect(await finishedWrites('other')).toEqual(new Set());
  expect(locks.size).toBe(available ? 2 : 0);
  work();
  await finished.finish(['3']);
  expect(device.removed).toEqual(['1', '2', '3']);
  expect(await finishedWrites('mine')).toEqual(new Set());
  expect(locks.size).toBe(0);
});

it('takes one out at once, without a lock or a timer, on a device that works', async () => {
  const request = vi.fn();
  useLocks({ ...withLocks, request });
  const { device, finished } = open('mine', { works: true });
  await finished.finish(['1']);
  // As the outbox's library does after it.
  await finished.finish(['1']);
  expect(device.removed).toEqual(['1']);
  expect(request).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it('leaves them alone once another tab has the outbox', async () => {
  useLocks(withLocks);
  const { device, finished } = open('mine');
  await finished.finish(['1']);
  finished.forget();
  await vi.advanceTimersByTimeAsync(0);
  expect(await finishedWrites('mine')).toEqual(new Set());
  device.save.mockClear();
  await vi.advanceTimersByTimeAsync(600_000);
  expect(device.save).not.toHaveBeenCalled();
});

it('tries again with longer waits, warns once, and stops after that', async () => {
  const { device, work, finished } = open('mine');
  await finished.finish(['1']);
  device.save.mockClear();
  await vi.advanceTimersByTimeAsync(600_000);
  // After 1, 2, 4, 8, 16 and 32 seconds, and then every minute.
  expect(device.save).toHaveBeenCalledTimes(14);
  expect(console.warn).toHaveBeenCalledOnce();
  work();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(device.removed).toEqual(['1']);
  expect(vi.getTimerCount()).toBe(0);
});

it('takes out what is done along with what it stores, all at once', async () => {
  const { device, work, finished } = open('mine');
  await finished.finish(['1']);
  await finished.store(['2']);
  finished.noteChanged(['3']);
  // One that is done in the meantime is not stored again.
  await finished.finish(['3'], 'record');
  device.save.mockClear();
  work();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.save).toHaveBeenCalledOnce();
  expect(device).toMatchObject({ removed: ['1', '3'], stored: ['2'], kept: { 3: 'record' } });
  expect(vi.getTimerCount()).toBe(0);
});

it('takes out what is done though there is no room for what it would store', async () => {
  const { device, work, finished } = open('mine');
  device.removes = true;
  await finished.store(['2']);
  expect(await finished.finish(['1'], 'record')).toBe(false);
  expect(device).toMatchObject({ removed: ['1'], stored: [], kept: {} });
  work();
  await vi.advanceTimersByTimeAsync(10_000);
  // The rows bring what the server took of the first.
  expect(device).toMatchObject({ removed: ['1'], stored: ['2'], kept: {} });
});

it('stores nothing without the older ones that are done', async () => {
  const { device, finished } = open('mine');
  device.stores = true;
  await finished.finish(['1']);
  expect(await finished.split('2', '2:row', 'part')).toBe(false);
  finished.noteChanged(['2'], true);
  expect(finished.isLess('2')).toBe(true);
  await finished.store(['2']);
  expect(finished.isLess('2')).toBe(true);
  expect(device).toMatchObject({ removed: [], stored: [], kept: {} });
  device.removes = true;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device).toMatchObject({ removed: ['1'], stored: ['2'], kept: { '2:row': 'part' } });
  expect(finished.isLess('2')).toBe(false);
});

it('takes out one that is not done only with those that are, or not at all', async () => {
  const { device, work, finished } = open('mine');
  await finished.finish(['1']);
  await expect(finished.takeOut('2')).rejects.toThrow('Lost');
  work();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.removed).toEqual(['1']);
  await finished.takeOut('2');
  expect(device.removed).toEqual(['1', '2']);
});

it('keeps a record of one that got through after it was taken out', async () => {
  const { device, work, finished } = open('mine', { works: true });
  await finished.takeOut('1');
  device.stores = false;
  expect(await finished.finish(['1'], 'record')).toBe(false);
  work();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device).toMatchObject({ removed: ['1'], kept: { 1: 'record' } });
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps a record as it was made while it waited, and none that was dropped', async () => {
  const { device, work, finished } = open('mine');
  await finished.finish(['1'], 'first');
  await finished.split('2', '2:a', 'part');
  await finished.split('2', '2:b', 'other part');
  expect(await finished.revise('1', (record) => `${record}, moved`)).toBe(true);
  expect(await finished.revise('2:a', () => null)).toBe(false);
  expect(await finished.revise('2:a', () => 'again')).toBe(false);
  work();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.kept).toEqual({ 1: 'first, moved', '2:b': 'other part' });
  // It is on the device by now.
  expect(await finished.revise('1', () => null)).toBe(false);
});

it('revises a record that is being stored only once that has ended', async () => {
  const { device, finished } = open('mine');
  let fail = () => {};
  device.save.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        fail = () => reject(new DOMException('Full', 'QuotaExceededError'));
      }),
  );
  const finishing = finished.finish(['1'], 'first');
  const revise = vi.fn(() => 'moved');
  const revising = finished.revise('1', revise);
  await vi.advanceTimersByTimeAsync(0);
  expect(revise).not.toHaveBeenCalled();
  fail();
  expect(await finishing).toBe(false);
  expect(await revising).toBe(true);
  expect(revise).toHaveBeenCalledWith('first');
});

it('has no timer left, and no longer wait, once all that waited was dropped', async () => {
  const { device, finished } = open('mine', { works: true });
  await finished.takeOut('1');
  device.stores = false;
  await finished.finish(['1'], 'record');
  await finished.revise('1', () => null);
  await vi.advanceTimersByTimeAsync(1000);
  expect(vi.getTimerCount()).toBe(0);
  await finished.store(['2']);
  device.stores = true;
  await vi.advanceTimersByTimeAsync(1000);
  expect(device.stored).toEqual(['2']);
});

it('stores nothing and says nothing while the account is signing out, but does so if it stays', async () => {
  const { device, work, finished } = open('mine');
  device.leaving = true;
  await finished.finish(['1']);
  await finished.store(['2']);
  work();
  await finished.finish(['3']);
  expect(device).toMatchObject({ removed: ['1', '3'], stored: [] });
  expect(console.warn).not.toHaveBeenCalled();
  device.leaving = false;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(device.stored).toEqual(['2']);
  expect(vi.getTimerCount()).toBe(0);
});

it('has one timer at a time, also after a sign-out that is called off', async () => {
  const { device, work, finished } = open('mine');
  let stay = () => {};
  device.stays = new Promise((resolve) => {
    stay = resolve;
  });
  await finished.finish(['1']);
  await vi.advanceTimersByTimeAsync(1000);
  work();
  await finished.finish([]);
  device.removes = false;
  await finished.finish(['2']);
  expect(vi.getTimerCount()).toBe(1);
  device.save.mockClear();
  stay();
  await vi.advanceTimersByTimeAsync(0);
  // The first wait is over, and was for what is gone by now.
  expect(device.save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(device.save).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(1);
});

it('stores a write again that changes while it is being stored', async () => {
  const { device, finished } = open('mine', { works: true });
  let version = 1;
  let stored = 0;
  let commit = () => {};
  device.save.mockImplementation(async () => {
    const storing = version;
    await new Promise<void>((resolve) => {
      commit = resolve;
    });
    stored = storing;
  });
  const first = finished.store(['1']);
  await vi.advanceTimersByTimeAsync(0);
  version = 2;
  const second = finished.store(['1']);
  commit();
  await first;
  await vi.advanceTimersByTimeAsync(0);
  commit();
  await second;
  expect(stored).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('warns once of a full device that can still remove what is done', async () => {
  const { device, finished } = open('mine');
  device.removes = true;
  for (const id of ['1', '2', '3']) {
    await finished.store(['4']);
    await finished.finish([id]);
  }
  expect(console.warn).toHaveBeenCalledOnce();
  device.stores = true;
  await finished.store(['4']);
  device.stores = false;
  await finished.store(['4']);
  expect(console.warn).toHaveBeenCalledTimes(2);
});

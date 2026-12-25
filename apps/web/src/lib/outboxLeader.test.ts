import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OutboxLeader, RELOAD_MS } from './outboxLeader';

type Request = { signal?: AbortSignal; grant: () => void };

/** Web Locks as browsers grant them: one holder per name, the rest in line. */
function fakeLocks() {
  let held = false;
  const line: Request[] = [];
  const release = () => {
    held = false;
    line.shift()?.grant();
  };
  return {
    request(
      _name: string,
      options: { ifAvailable?: boolean; signal?: AbortSignal },
      callback: (lock: object | null) => Promise<void> | undefined,
    ) {
      return new Promise<void>((resolve, reject) => {
        const grant = () => {
          held = true;
          void Promise.resolve(callback({})).then(() => {
            resolve();
            release();
          });
        };
        if (!held) grant();
        else if (options.ifAvailable) void Promise.resolve(callback(null)).then(() => resolve());
        else {
          const request = { signal: options.signal, grant };
          line.push(request);
          options.signal?.addEventListener('abort', () => {
            if (line.includes(request)) line.splice(line.indexOf(request), 1);
            reject(options.signal?.reason);
          });
        }
      });
    },
    query: async () => ({ held: held ? [{ name: 'outbox' }] : [] }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() });
});

afterEach(() => void vi.useRealTimers());

it('gives the outbox back to a tab that reloads, though others are in line', async () => {
  const [before, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
  if (!before || !second || !third) throw new Error('Missing leaders');
  for (const tab of [before, second, third]) await tab.requestLeadership();
  before.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS / 2);
  const reloaded = new OutboxLeader('outbox');
  expect(await reloaded.requestLeadership()).toBe(true);
  await vi.advanceTimersByTimeAsync(RELOAD_MS * 3);
  expect([second, third].map((tab) => tab.isLeader())).toEqual([false, false]);
  // They are still in line for when it closes.
  reloaded.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS);
  expect([second, third].filter((tab) => tab.isLeader())).toHaveLength(1);
});

it('gives the outbox back to a tab that reloads twice in a row', async () => {
  const [before, second] = [1, 2].map(() => new OutboxLeader('outbox'));
  if (!before || !second) throw new Error('Missing leaders');
  await before.requestLeadership();
  await second.requestLeadership();
  before.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS / 5);
  const once = new OutboxLeader('outbox');
  expect(await once.requestLeadership()).toBe(true);
  await vi.advanceTimersByTimeAsync(RELOAD_MS * 0.7);
  once.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS / 2);
  expect(second.isLeader()).toBe(false);
  expect(await new OutboxLeader('outbox').requestLeadership()).toBe(true);
});

it('gives the outbox to one tab, and to the next in line when that one closes', async () => {
  const [first, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
  if (!first || !second || !third) throw new Error('Missing leaders');
  const changed = vi.fn();
  second.onLeadershipChange(changed);

  expect(await first.requestLeadership()).toBe(true);
  expect(await second.requestLeadership()).toBe(false);
  expect(await third.requestLeadership()).toBe(false);
  expect([first, second, third].map((tab) => tab.isLeader())).toEqual([true, false, false]);

  first.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS);
  expect(second.isLeader()).toBe(true);
  expect(changed).toHaveBeenCalledExactlyOnceWith(true);
  expect([first, third].map((tab) => tab.isLeader())).toEqual([false, false]);

  second.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS);
  expect(third.isLeader()).toBe(true);
});

it('never takes over after it was released while in line', async () => {
  const [first, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
  if (!first || !second || !third) throw new Error('Missing leaders');
  await first.requestLeadership();
  await second.requestLeadership();
  await third.requestLeadership();
  second.releaseLeadership();
  first.releaseLeadership();
  await vi.advanceTimersByTimeAsync(RELOAD_MS);
  expect(third.isLeader()).toBe(true);
  expect(second.isLeader()).toBe(false);
});

it('gives the outbox to a tab with something to write, though another in line has the lock for a moment', async () => {
  const [first, second] = [1, 2].map(() => new OutboxLeader('outbox'));
  if (!first || !second) throw new Error('Missing leaders');
  await first.requestLeadership();
  await second.requestLeadership();
  first.releaseLeadership();
  await vi.advanceTimersByTimeAsync(1);
  expect(second.isVacant()).toBe(true);
  // As a third tab does when its turn in line comes.
  void navigator.locks.request(
    'outbox',
    {},
    () => new Promise<void>((resolve) => setTimeout(resolve, 20)),
  );
  const takenOver = second.takeOver();
  await vi.advanceTimersByTimeAsync(RELOAD_MS / 20);
  await takenOver;
  expect(second.isLeader()).toBe(true);
});

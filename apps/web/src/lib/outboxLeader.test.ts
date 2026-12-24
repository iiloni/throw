import { beforeEach, expect, it, vi } from 'vitest';
import { OutboxLeader } from './outboxLeader';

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
  };
}

beforeEach(() => {
  Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks() });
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
  await vi.waitFor(() => expect(second.isLeader()).toBe(true));
  expect(changed).toHaveBeenCalledExactlyOnceWith(true);
  expect([first, third].map((tab) => tab.isLeader())).toEqual([false, false]);

  second.releaseLeadership();
  await vi.waitFor(() => expect(third.isLeader()).toBe(true));
});

it('never takes over after it was released while in line', async () => {
  const [first, second, third] = [1, 2, 3].map(() => new OutboxLeader('outbox'));
  if (!first || !second || !third) throw new Error('Missing leaders');
  await first.requestLeadership();
  await second.requestLeadership();
  await third.requestLeadership();
  second.releaseLeadership();
  first.releaseLeadership();
  await vi.waitFor(() => expect(third.isLeader()).toBe(true));
  expect(second.isLeader()).toBe(false);
});

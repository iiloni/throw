import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', () => ({ removedKey: (userId: string) => `mark:${userId}` }));

let countHeld: typeof import('./signOutMark').countHeld;
let isHeld: typeof import('./signOutMark').isHeld;
let isLeaving: typeof import('./signOutMark').isLeaving;
let tellWhenHeld: typeof import('./signOutMark').tellWhenHeld;
let noteSaving: typeof import('./signOutMark').noteSaving;
let SETTLE_MS: number;
let COUNT_LIMIT_MS: number;

type Request = { mode: string; run: () => void };

/** One lock, shared by some or held by one, in the order it was asked for. */
function lockManager() {
  const waiting: Request[] = [];
  let sharing = 0;
  let exclusive = false;
  const grant = () => {
    const [next] = waiting;
    if (!next || exclusive || (next.mode !== 'shared' && sharing > 0)) return;
    waiting.shift();
    next.run();
    grant();
  };
  const request = (_name: string, options: LockOptions, act: () => unknown) =>
    new Promise((resolve, reject) => {
      const mode = options.mode ?? 'exclusive';
      const entry = {
        mode,
        run: () => {
          if (mode === 'shared') sharing += 1;
          else exclusive = true;
          Promise.resolve(act())
            .then(resolve, reject)
            .finally(() => {
              if (mode === 'shared') sharing -= 1;
              else exclusive = false;
              grant();
            });
        },
      };
      options.signal?.addEventListener('abort', () => {
        const index = waiting.indexOf(entry);
        if (index < 0) return;
        waiting.splice(index, 1);
        reject(options.signal?.reason);
        grant();
      });
      waiting.push(entry);
      grant();
    });
  return { request };
}

const count = vi.fn(async () => 0);

beforeEach(async () => {
  localStorage.clear();
  // A page that has counted nothing yet.
  vi.resetModules();
  ({ COUNT_LIMIT_MS, countHeld, isHeld, isLeaving, noteSaving, SETTLE_MS, tellWhenHeld } =
    await import('./signOutMark'));
  count.mockReset().mockResolvedValue(0);
  vi.stubGlobal('navigator', { locks: lockManager() });
});
afterEach(() => vi.unstubAllGlobals());

describe('counting the changes of an account that is to be signed out', () => {
  it('waits for a tab that is still storing one', async () => {
    let store = () => {};
    const stored = new Promise<void>((resolve) => {
      store = resolve;
    });
    void tellWhenHeld('ada', () => stored);
    await Promise.resolve();
    const counted = countHeld('ada', 0, count);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isHeld('ada')).toBe(true);
    expect(isLeaving('ada')).toBe(false);
    expect(count).not.toHaveBeenCalled();
    count.mockResolvedValue(1);
    store();
    expect(await counted).toEqual({ pending: 1 });
    expect(isHeld('ada')).toBe(false);
  });

  it('waits for what is being saved outside the outbox', async () => {
    void tellWhenHeld('ada', async () => {});
    let store = () => {};
    const saved = noteSaving(
      new Promise<void>((resolve) => {
        store = resolve;
      }),
    );
    // One that fails is over too.
    noteSaving(Promise.reject(new Error('Full'))).catch(() => {});
    await Promise.resolve();
    const counted = countHeld('ada', 0, count);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(count).not.toHaveBeenCalled();
    count.mockResolvedValue(1);
    store();
    await saved;
    expect(await counted).toEqual({ pending: 1 });
  });

  it('asks when the device does not say how many there are', async () => {
    vi.useFakeTimers();
    try {
      count.mockReturnValue(new Promise(() => {}));
      const counted = countHeld('ada', 5, count);
      await vi.advanceTimersByTimeAsync(COUNT_LIMIT_MS + SETTLE_MS);
      expect(await counted).toEqual({ pending: null });
      expect(isHeld('ada')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes no time when each tab has heard of it', async () => {
    for (let tab = 0; tab < 3; tab += 1) void tellWhenHeld('ada', async () => {});
    await Promise.resolve();
    const start = performance.now();
    expect(await countHeld('ada', 0, count)).toBeNull();
    expect(performance.now() - start).toBeLessThan(SETTLE_MS / 4);
    expect(isLeaving('ada')).toBe(true);
  });

  it('leaves tabs the time to hear that the last count is over', async () => {
    count.mockResolvedValueOnce(1);
    expect(await countHeld('ada', 0, count)).toEqual({ pending: 1 });
    // A tab that is late to hear of that says only then that it may save again.
    let store = () => {};
    const stored = new Promise<void>((resolve) => {
      store = resolve;
    });
    setTimeout(() => void tellLate(), SETTLE_MS / 2);
    const tellLate = () =>
      navigator.locks.request('mark:ada:saving', { mode: 'shared' }, () => stored);
    setTimeout(() => {
      count.mockResolvedValue(2);
      store();
    }, SETTLE_MS * 1.2);
    expect(await countHeld('ada', 1, count)).toEqual({ pending: 2 });
  });

  it('goes on without a tab that does not answer', async () => {
    void tellWhenHeld('ada', () => new Promise(() => {}));
    await Promise.resolve();
    const start = performance.now();
    expect(await countHeld('ada', 0, count)).toBeNull();
    expect(performance.now() - start).toBeGreaterThan(SETTLE_MS * 0.9);
    expect(performance.now() - start).toBeLessThan(SETTLE_MS * 2);
  });

  it('works without Web Locks', async () => {
    vi.stubGlobal('navigator', {});
    await tellWhenHeld('ada', async () => {});
    count.mockResolvedValueOnce(2);
    expect(await countHeld('ada', 1, count)).toEqual({ pending: 2 });
    expect(await countHeld('ada', 2, count)).toBeNull();
    expect(isLeaving('ada')).toBe(true);
  });
});

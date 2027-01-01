import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./auth', () => ({ removedKey: (userId: string) => `mark:${userId}` }));

let countHeld: typeof import('./signOutMark').countHeld;
let isHeld: typeof import('./signOutMark').isHeld;
let isLeaving: typeof import('./signOutMark').isLeaving;
let tellWhenHeld: typeof import('./signOutMark').tellWhenHeld;
let noteSaving: typeof import('./signOutMark').noteSaving;
let stillMarked: typeof import('./signOutMark').stillMarked;
let storeSession: typeof import('./signOutMark').storeSession;
let withLock: typeof import('./signOutMark').withLock;
let SETTLE_MS: number;
let COUNT_LIMIT_MS: number;

type Request = { mode: string; run: () => void };

/** Locks, each shared by some or held by one, in the order they were asked for. */
function lockManager() {
  const locks = new Map<string, ReturnType<typeof oneLock>>();
  return {
    request: (name: string, options: LockOptions, act: (lock: object | null) => unknown) => {
      const lock = locks.get(name) ?? oneLock();
      locks.set(name, lock);
      return lock(options, act);
    },
  };
}

function oneLock() {
  const waiting: Request[] = [];
  let sharing = 0;
  let exclusive = false;
  /** Has the one that holds it hear that it was taken away. */
  let lose = () => {};
  const grant = () => {
    const [next] = waiting;
    if (!next || exclusive || (next.mode !== 'shared' && sharing > 0)) return;
    waiting.shift();
    next.run();
    grant();
  };
  return (options: LockOptions, act: (lock: object | null) => unknown) =>
    new Promise((resolve, reject) => {
      const mode = options.mode ?? 'exclusive';
      if (options.ifAvailable && (exclusive || sharing > 0 || waiting.length > 0))
        return resolve(act(null));
      const entry = {
        mode,
        run: () => {
          if (mode === 'shared') sharing += 1;
          else exclusive = true;
          let isLost = false;
          lose = () => {
            isLost = true;
            exclusive = false;
            reject(new DOMException('Taken', 'AbortError'));
          };
          Promise.resolve(act({}))
            .then(resolve, reject)
            .finally(() => {
              if (isLost) return;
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
      if (options.steal) {
        lose();
        waiting.unshift(entry);
      } else waiting.push(entry);
      grant();
    });
}

const count = vi.fn(async () => 0);

beforeEach(async () => {
  localStorage.clear();
  // A page that has counted nothing yet.
  vi.resetModules();
  ({
    COUNT_LIMIT_MS,
    countHeld,
    isHeld,
    isLeaving,
    noteSaving,
    SETTLE_MS,
    stillMarked,
    storeSession,
    tellWhenHeld,
    withLock,
  } = await import('./signOutMark'));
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

describe('signing in to an account', () => {
  const mark = (value = 'true') => localStorage.setItem('mark:ada', value);
  const store = vi.fn(async () => {});
  /** Another tab holds what the device keeps of the account until the result is called. */
  function holdStorage() {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // Rejects as the lock is taken away.
    navigator.locks.request('mark:ada', {}, () => held).catch(() => {});
    return release;
  }
  beforeEach(() => {
    store.mockReset().mockResolvedValue();
    vi.useFakeTimers();
    // Fake timers do not reach the browser's own.
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(new DOMException('Too late', 'TimeoutError')), ms);
      return abort.signal;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('takes no time when nobody is signing it out', async () => {
    await storeSession('ada', store);
    expect(store).toHaveBeenCalledOnce();
    vi.stubGlobal('navigator', {});
    void storeSession('ada', store);
    expect(store).toHaveBeenCalledTimes(2);
  });

  it('waits for the tab that deletes its data, and for its last changes to arrive', async () => {
    mark();
    const release = holdStorage();
    void storeSession('ada', store);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(store).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 0.9);
    expect(store).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SETTLE_MS * 0.2);
    expect(store).toHaveBeenCalledOnce();
  });

  it('does not wait for good, and is no longer signing out by the time it is stored', async () => {
    mark();
    holdStorage();
    const seen: boolean[] = [];
    store.mockImplementation(async () => void seen.push(isHeld('ada')));
    void storeSession('ada', store);
    await vi.advanceTimersByTimeAsync(19_900);
    expect(isLeaving('ada')).toBe(true);
    await vi.advanceTimersByTimeAsync(200);
    // For the stuck tab to see before there is anything new to delete.
    expect(isHeld('ada')).toBe(false);
    expect(store).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(seen).toEqual([false]);
  });

  it('calls off a sign-out that has yet to delete anything, with or without locks', async () => {
    for (const navigator of [{ locks: lockManager() }, {}]) {
      vi.stubGlobal('navigator', navigator);
      store.mockClear();
      mark();
      const goesOn = stillMarked('ada');
      expect(await goesOn()).toBe(true);
      void storeSession('ada', store);
      await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
      expect(await goesOn()).toBe(false);
      expect(store).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(SETTLE_MS);
      expect(store).toHaveBeenCalledOnce();
    }
  });

  it('keeps an update from loading the page over a session that is not stored yet', async () => {
    const { isUpdateReloadBlocked } = await import('./useUpdateReloadBlocked');
    mark();
    void storeSession('ada', store);
    await vi.advanceTimersByTimeAsync(0);
    expect(isUpdateReloadBlocked()).toBe(true);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(isUpdateReloadBlocked()).toBe(false);
  });

  it('lets others at its data again when it could not be stored', async () => {
    store.mockRejectedValueOnce(new Error('Full'));
    await expect(storeSession('ada', store)).rejects.toThrow('Full');
    await navigator.locks.request('mark:ada', {}, store);
    expect(store).toHaveBeenCalledTimes(2);
  });

  it('is seen by a tab that was asleep, though it hears of it late', async () => {
    mark();
    const goesOn = stillMarked('ada');
    vi.setSystemTime(Date.now() + 60_000);
    const asked = goesOn();
    await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
    localStorage.removeItem('mark:ada');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(await asked).toBe(false);
  });

  it('is seen by a tab that was asleep for less than the limit', async () => {
    mark();
    const goesOn = stillMarked('ada');
    vi.setSystemTime(Date.now() + 10_000);
    const asked = goesOn();
    localStorage.removeItem('mark:ada');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(await asked).toBe(false);
  });

  it('leaves no stuck tab in the way of what comes after it', async () => {
    mark();
    holdStorage();
    void storeSession('ada', store);
    await vi.advanceTimersByTimeAsync(20_000 + SETTLE_MS);
    expect(store).toHaveBeenCalledOnce();
    // At once: neither a sign-in nor a sign-out waits for that tab again.
    void storeSession('ada', store);
    const work = vi.fn(async () => 'done');
    const worked = withLock('mark:ada', work);
    await vi.advanceTimersByTimeAsync(0);
    expect(store).toHaveBeenCalledTimes(2);
    expect(await worked).toBe('done');
  });

  it('is waited for only once by a slow sign-out, however many steps are left', async () => {
    mark();
    const goesOn = stillMarked('ada');
    vi.setSystemTime(Date.now() + 60_000);
    const woke = Date.now();
    const asked = (async () => {
      for (let step = 0; step < 9; step += 1) await goesOn();
      return Date.now() - woke;
    })();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await asked).toBe(SETTLE_MS);
  });

  it('is seen by all of the steps that a tab which was asleep takes at once', async () => {
    mark();
    const goesOn = stillMarked('ada');
    vi.setSystemTime(Date.now() + 10_000);
    const asked = Promise.all([goesOn(), goesOn()]);
    localStorage.removeItem('mark:ada');
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(await asked).toEqual([false, false]);
  });

  it.each([true, false])(
    'does not hold up for good a tab that gets its timers late, marked: %s',
    async (isMarked) => {
      mark();
      const goesOn = stillMarked('ada');
      vi.setSystemTime(Date.now() + 60_000);
      // As in a tab that has been hidden for a while.
      const start = globalThis.setTimeout;
      vi.stubGlobal('setTimeout', (run: () => void) => start(run, 60_000));
      const asked = vi.fn();
      void goesOn().then(asked);
      await vi.advanceTimersByTimeAsync(150_000);
      // As late as in the last wait.
      if (!isMarked) localStorage.removeItem('mark:ada');
      await vi.advanceTimersByTimeAsync(40_000);
      expect(asked).toHaveBeenCalledExactlyOnceWith(isMarked);
    },
  );

  describe('while a tab sleeps, which hears of it only after its overdue timers', () => {
    let hear: ReturnType<typeof vi.fn<() => void>>;
    let start: typeof setTimeout;
    beforeEach(() => {
      hear = vi.fn<() => void>();
      start = globalThis.setTimeout;
      // As Chromium does when a tab wakes: what other tabs did arrives right before the answer.
      const { locks } = navigator;
      const request = async (name: string, options: LockOptions, act: () => void) => {
        if (name === 'mark:ada:hear') {
          hear();
          await new Promise<void>((resolve) => start(resolve, 1));
          localStorage.removeItem('mark:ada');
        }
        return locks.request(name, options, act);
      };
      vi.stubGlobal('navigator', { locks: { request } });
    });
    const haveTimersLate = () =>
      vi.stubGlobal('setTimeout', (run: () => void) => start(run, 60_000));

    it('is seen by its sign-out after the last wait', async () => {
      mark();
      const goesOn = stillMarked('ada');
      vi.setSystemTime(Date.now() + 60_000);
      haveTimersLate();
      const asked = vi.fn();
      void goesOn().then(asked);
      await vi.advanceTimersByTimeAsync(170_000);
      expect(hear).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(asked).toHaveBeenCalledExactlyOnceWith(false);
    });

    it('is seen by its sign-out after a sleep too short to wait for', async () => {
      mark();
      const goesOn = stillMarked('ada');
      expect(await goesOn()).toBe(true);
      expect(hear).not.toHaveBeenCalled();
      // Long enough for a new session to be stored.
      vi.setSystemTime(Date.now() + SETTLE_MS * 1.9);
      const asked = goesOn();
      await vi.advanceTimersByTimeAsync(1);
      expect(await asked).toBe(false);
    });

    it('is stored only once the tab that signs in has heard of other changes', async () => {
      mark();
      hear.mockImplementation(() => void start(() => localStorage.setItem('accounts', 'new'), 1));
      const seen: (string | null)[] = [];
      store.mockImplementation(async () => void seen.push(localStorage.getItem('accounts')));
      void storeSession('ada', store);
      await vi.advanceTimersByTimeAsync(SETTLE_MS + 1);
      expect(seen).toEqual(['new']);
    });

    it('is seen by its count, which then signs nobody out', async () => {
      haveTimersLate();
      count.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + 60_000);
        return 0;
      });
      const counted = vi.fn();
      void countHeld('ada', 5, count).then(counted);
      await vi.advanceTimersByTimeAsync(170_000);
      expect(hear).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(counted).toHaveBeenCalledExactlyOnceWith({ pending: null });
      expect(isHeld('ada')).toBe(false);
    });
  });

  it('is not signed out by a count that was stuck', async () => {
    let answer = (_: number) => {};
    count.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const counted = navigator.locks.request('mark:ada', {}, () => countHeld('ada', 5, count));
    void storeSession('ada', store);
    await vi.advanceTimersByTimeAsync(100);
    // The sign-in has gone ahead.
    localStorage.removeItem('mark:ada');
    answer(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(await counted).toEqual({ pending: null });
    expect(isHeld('ada')).toBe(false);
  });
});

describe('a lock that a tab has for too long', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(new DOMException('Too late', 'TimeoutError')), ms);
      return abort.signal;
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('goes to the next, and the first still ends as its own work does', async () => {
    let finish = (_: string) => {};
    const first = withLock('lock', () => new Promise<string>((resolve) => (finish = resolve)));
    const ended = vi.fn();
    void first.then(ended, ended);
    const second = vi.fn(async () => 'second');
    const next = withLock('lock', second);
    await vi.advanceTimersByTimeAsync(19_900);
    expect(second).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(await next).toBe('second');
    expect(ended).not.toHaveBeenCalled();
    finish('first');
    expect(await first).toBe('first');
  });

  it('passes on what goes wrong in the work', async () => {
    const fails = () => Promise.reject(new Error('Broken'));
    await expect(withLock('lock', fails)).rejects.toThrow('Broken');
    expect(await withLock('lock', () => 1)).toBe(1);
  });
});

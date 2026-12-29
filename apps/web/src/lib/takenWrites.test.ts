import { createCollection, createTransaction, type PendingMutation } from '@tanstack/react-db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type LogPosition, RESUME_KEY, ShapeLogs } from './shapeLog';
import { GIVE_UP_MS, LOOK_MS, PLACE_MS, type TakenStore, TakenWrites } from './takenWrites';

type Row = { id: string; text: string; color?: string };
type Params = {
  begin: () => void;
  write: (message: { type: 'insert' | 'update' | 'delete'; value: Row }) => void;
  commit: () => true | Promise<void>;
  markReady: () => void;
  metadata: { collection: { set: (key: string, value: unknown) => void } };
};

const at = (offset: string, handle = 'log'): LogPosition => ({ handle, offset });

/** The device: what it keeps outlives its pages. */
function device() {
  const taken = new Map<string, string>();
  const store: TakenStore = {
    take: async (id, value) => void taken.set(id, value),
    all: async () => [...taken].map(([id, value]) => ({ id, value })),
    get: async (id) => taken.get(id) ?? null,
    revise: async (id, revise) => {
      const value = taken.get(id);
      const next = value === undefined ? null : revise(value);
      if (next === null) taken.delete(id);
      else taken.set(id, next);
    },
    forget: async (id, value) => {
      if (value === undefined || taken.get(id) === value) taken.delete(id);
    },
  };
  const saved = {
    row: { id: 'a', text: 'old' } as Row | null,
    position: null as LogPosition | null,
  };
  /** Collections whose rows it does not give. */
  const unread = new Set<string>();
  let behind = false;
  let looking: Promise<unknown> = Promise.resolve();

  /** Opens a page, whose collection starts with the device's saved rows. */
  function open() {
    const logs = new ShapeLogs();
    const seen = new Set<number>();
    const waiting = new Map<number, () => void>();
    const stops: (() => void)[] = [];
    let params: Params | undefined;
    const followed = logs.follow({
      id: 'notes',
      getKey: (row: Row) => row.id,
      startSync: true,
      gcTime: 0,
      utils: {
        awaitTxId: (txid: number) =>
          new Promise<boolean>((resolve, reject) => {
            if (seen.has(txid)) return resolve(true);
            waiting.set(txid, () => resolve(true));
            stops.push(() => reject(new Error('Stream aborted')));
          }),
      },
      sync: {
        sync: (given: unknown) => {
          params = given as Params;
        },
      },
    });
    const { sync } = followed.sync;
    const collection = createCollection<Row, string>({
      ...followed,
      sync: {
        // The device says where its rows are as the collection starts.
        sync: (given: Params) => {
          const resume = saved.position && { kind: 'resume', ...saved.position };
          const metadata = { ...given.metadata.collection, get: () => resume };
          sync({ ...given, metadata: { ...given.metadata, collection: metadata } });
        },
      },
    } as never);
    const stream = (position: LogPosition, row: Row | null, ...txids: number[]) => {
      if (!params) throw new Error('The collection has not started');
      params.begin();
      const known = collection._state.syncedData.has('a');
      if (row) params.write({ type: known ? 'update' : 'insert', value: row });
      else if (known) params.write({ type: 'delete', value: { id: 'a', text: '' } });
      params.metadata.collection.set(RESUME_KEY, { kind: 'resume', ...position });
      params.commit();
      if (!behind) Object.assign(saved, { row, position });
      for (const txid of txids) {
        seen.add(txid);
        waiting.get(txid)?.();
      }
    };
    /** As the database's rows are put in. */
    const hydrate = () => {
      if (!params || !saved.row) return;
      params.begin();
      params.write({ type: 'insert', value: saved.row });
      params.commit();
    };
    hydrate();
    /** A second collection, of which nothing streams. */
    const others = Object.create(collection, { id: { value: 'others' } }) as typeof collection;
    const writes = new TakenWrites(
      logs,
      { notes: collection as never, others: others as never },
      {
        store,
        rows: {
          savedPosition: async (id) => {
            await looking;
            if (unread.has(id)) throw new Error('Not given');
            return saved.position;
          },
          isBehind: () => behind,
        },
      },
    );
    const mutation = (text: string, type = 'update') => {
      const modified = { id: 'a', text };
      return {
        type,
        key: 'a',
        globalKey: 'KEY::notes/a',
        modified,
        original: { id: 'a', text: 'old' },
        changes: { text },
        collection,
        optimistic: true,
        mutationId: '',
        createdAt: new Date(),
        updatedAt: new Date(),
      } as unknown as PendingMutation;
    };
    return {
      stream,
      log: logs.of('notes'),
      writes,
      take: async (id: string, text: string, txid: number, type?: string, implied?: boolean) => {
        const sentAt = await writes.placeOf('notes');
        return writes.take(id, [{ mutation: mutation(text, type), txid, sentAt, implied }]);
      },
      mutation,
      otherMutation: () => ({
        ...mutation('other'),
        key: 'b',
        globalKey: 'KEY::others/b',
        collection: others as never,
      }),
      /** Nothing used the collection for a while, and then something does. */
      restart: async () => {
        await collection.cleanup();
        for (const stop of stops.splice(0)) stop();
        collection.startSyncImmediate();
        hydrate();
      },
      /** Sends a write of another row, which holds back what streams until it is done. */
      send: () => {
        let done = () => {};
        const sent = createTransaction({
          mutationFn: () =>
            new Promise<void>((resolve) => {
              done = resolve;
            }),
        });
        sent.mutate(() => collection.insert({ id: 'b', text: 'other' }));
        return () => done();
      },
      text: () => collection.get('a')?.text,
      row: () => collection.get('a'),
    };
  }
  return {
    open,
    saved,
    taken,
    unread,
    store,
    /** The database answers only once this has. */
    lookAfter: (until: Promise<unknown>) => {
      looking = until;
    },
    failSaves: () => {
      behind = true;
    },
  };
}

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const settle = () => vi.advanceTimersByTimeAsync(50);

/** A device whose app closed after the server took "mine" as 7, before that streamed back. */
async function closedInBetween() {
  const kept = device();
  kept.saved.position = at('10_0');
  expect(await kept.open().take('w', 'mine', 7)).toBe(true);
  expect(kept.taken.size).toBe(1);
  return kept;
}

/** What a page shows that opens now and streams nothing. */
async function textOffline(kept: ReturnType<typeof device>) {
  const page = kept.open();
  await page.writes.restore();
  return page.text();
}

describe('a page that opens after a write was taken', () => {
  it('shows it until it streams back, and then forgets it', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    expect(page.text()).toBe('old');
    await page.writes.restore();
    expect(page.text()).toBe('mine');
    // What streams before the write is older than it.
    page.stream(at('11_0'), { id: 'a', text: 'theirs, before' }, 6);
    await settle();
    expect(page.text()).toBe('mine');
    page.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
    await settle();
    expect(page.text()).toBe('mine');
    expect(kept.taken.size).toBe(0);
  });

  it('moves one along, and forgets it, that the device could keep only later', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const page = kept.open();
    let late = '';
    kept.store.take = async (_, value) => {
      late = value;
      throw new DOMException('Full', 'QuotaExceededError');
    };
    expect(await page.take('w', 'mine', 7)).toBe(false);
    // As `FinishedWrites` does once there is room.
    kept.taken.set('w', late);
    page.stream(at('11_0'), { id: 'a', text: 'theirs' });
    await settle();
    expect(kept.taken.get('w')).toContain('11_0');
    page.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it.each([
    ['drops one that waits for room', true, 0],
    ['leaves one that another tab may have moved', false, 1],
  ])('%s once it is given up in another log', async (_, waits, left) => {
    const kept = device();
    kept.saved.position = at('10_0');
    const { revise } = kept.store;
    kept.store.revise = (id, change) => revise(id, (value) => change(value, waits));
    const page = kept.open();
    expect(await page.take('w', 'mine', 7)).toBe(true);
    // The device does not say which log its rows are of, so the place in the first one stays.
    kept.unread.add('notes');
    page.stream(at('3_0', 'other'), { id: 'a', text: 'old' });
    await settle();
    expect(kept.taken.get('w')).toContain('10_0');
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    page.stream(at('4_0', 'other'), { id: 'a', text: 'old' });
    await settle();
    expect(kept.taken.size).toBe(left);
  });

  it('never shows it over a newer edit of another device', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    await page.writes.restore();
    page.stream(at('13_0'), { id: 'a', text: 'theirs, after' }, 7, 8);
    // Before anything is painted.
    await Promise.resolve().then(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(page.text()).toBe('theirs, after');
    page.stream(at('14_0'), { id: 'a', text: 'theirs again' }, 9);
    expect(page.text()).toBe('theirs again');
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it.each([
    ['its own row and a newer one', { id: 'a', text: 'newer' }, at('13_0')],
    ['that the row was deleted', null, at('13_0')],
    ['rows of another log', { id: 'a', text: 'newer' }, at('3_0', 'other')],
    ['rows without a place in a log', { id: 'a', text: 'newer' }, null],
  ])('drops one that an older build left while it saved %s', async (_, row, position) => {
    const kept = await closedInBetween();
    Object.assign(kept.saved, { row, position });
    const page = kept.open();
    const shown: (string | undefined)[] = [];
    const before = page.text();
    const restored = page.writes.restore();
    shown.push(page.text());
    await restored;
    shown.push(page.text());
    await settle();
    shown.push(page.text());
    expect(new Set(shown)).toEqual(new Set([before]));
    expect(kept.taken.size).toBe(0);
  });

  it('drops it once another log takes over that has it', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    await page.writes.restore();
    expect(page.text()).toBe('mine');
    page.stream(at('0_inf', 'other'), { id: 'a', text: 'restored' }, 7);
    // Before anything is painted.
    await vi.advanceTimersByTimeAsync(0);
    expect(page.text()).toBe('restored');
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it('gives up on one that a stream which has caught up never brings', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    await page.writes.restore();
    // However long the stream is down.
    await vi.advanceTimersByTimeAsync(10 * GIVE_UP_MS);
    page.stream(at('10_0'), { id: 'a', text: 'old' });
    await settle();
    expect(page.text()).toBe('mine');
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    page.stream(at('10_0'), { id: 'a', text: 'old' });
    await settle();
    expect(page.text()).toBe('old');
    expect(kept.taken.size).toBe(0);
  });

  it('says that it covers a row until that shows as it streamed, or it is given up', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    const seen: [boolean, string | undefined][] = [];
    page.writes.onCovered(() => seen.push([page.writes.isCovered('notes'), page.text()]));
    expect(page.writes.isCovered('notes')).toBe(false);
    await page.writes.restore();
    expect(seen).toEqual([[true, 'mine']]);
    expect(page.writes.isCovered('others')).toBe(false);
    page.stream(at('20_0'), { id: 'a', text: 'newer' }, 7, 8);
    expect(page.writes.isCovered('notes')).toBe(true);
    await settle();
    expect(seen.length).toBeGreaterThan(1);
    for (const each of seen.slice(1)) expect(each).toEqual([false, 'newer']);

    const other = await closedInBetween();
    const later = other.open();
    await later.writes.restore();
    later.stream(at('10_0'), { id: 'a', text: 'old' });
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    expect(later.writes.isCovered('notes')).toBe(true);
    later.stream(at('10_0'), { id: 'a', text: 'old' });
    await settle();
    expect(later.writes.isCovered('notes')).toBe(false);
  });

  it('says so too while another write holds back the row that has streamed', async () => {
    const kept = await closedInBetween();
    const page = kept.open();
    await page.writes.restore();
    const seen: (string | undefined)[] = [];
    page.writes.onCovered(() => page.writes.isCovered('notes') || seen.push(page.text()));
    const sent = page.send();
    page.stream(at('20_0'), { id: 'a', text: 'newer' }, 7, 8);
    await settle();
    expect(page.text()).toBe('mine');
    expect(page.writes.isCovered('notes')).toBe(true);
    sent();
    await settle();
    expect(page.text()).toBe('newer');
    expect(page.writes.isCovered('notes')).toBe(false);
    expect(new Set(seen)).toEqual(new Set(['newer']));
  });

  it('does not say so of one that this page sent', async () => {
    const page = device().open();
    await page.take('w', 'mine', 7);
    page.writes.show('w');
    expect(page.text()).toBe('mine');
    expect(page.writes.isCovered('notes')).toBe(false);
  });

  it('shows the later of two changes to a row, in whichever order they are read', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const first = kept.open();
    await first.take('z', 'one', 7);
    await first.take('a', 'two', 8);
    kept.store.all = async () => [...kept.taken].reverse().map(([id, value]) => ({ id, value }));
    const page = kept.open();
    await page.writes.restore();
    expect(page.text()).toBe('two');
    page.stream(at('11_0'), { id: 'a', text: 'one' }, 7);
    await settle();
    expect(page.text()).toBe('two');
  });

  it('never shows one that changed nothing over a later change that streamed', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const first = kept.open();
    // The server had this value already, so its transaction never streams.
    await first.take('nothing', 'one', 7);
    await first.take('later', 'two', 8);
    first.writes.show('nothing');
    first.stream(at('12_0'), { id: 'a', text: 'two' }, 8);
    await settle();
    expect(first.text()).toBe('two');
    expect(kept.taken.size).toBe(0);
  });

  it('does not show it on the next page either, when this one closes at once', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const first = kept.open();
    await first.take('nothing', 'one', 7);
    await first.take('later', 'two', 8);
    // Neither is forgotten before the page closes.
    kept.store.forget = async () => {};
    first.stream(at('12_0'), { id: 'a', text: 'two' }, 8);
    await settle();
    const next = kept.open();
    await next.writes.restore();
    expect(next.text()).toBe('two');
    next.stream(at('13_0'), { id: 'a', text: 'theirs' }, 9);
    await settle();
    expect(next.text()).toBe('theirs');
  });

  it('ends on what the server has when two changes were committed in the other order', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    // Two tabs sent them at once. The first got its number first, and was committed last.
    await kept.open().take('first', 'one', 7);
    await kept.open().take('second', 'two', 8);
    const page = kept.open();
    await page.writes.restore();
    page.stream(at('12_0'), { id: 'a', text: 'two' }, 8);
    await settle();
    page.stream(at('13_0'), { id: 'a', text: 'one' }, 7);
    await settle();
    expect(page.text()).toBe('one');
    expect(kept.saved.row?.text).toBe('one');
    expect(kept.taken.size).toBe(0);
  });

  it('keeps each of two changes that stream while another write is being sent', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    await kept.open().take('text', 'mine', 7);
    const first = kept.open();
    await first.writes.take('color', [
      {
        mutation: { ...first.mutation('old'), changes: { color: 'red' } },
        txid: 8,
        sentAt: at('10_0'),
      },
    ]);
    const page = kept.open();
    await page.writes.restore();
    expect(page.row()).toMatchObject({ text: 'mine', color: 'red' });
    const done = page.send();
    page.stream(at('12_0'), { id: 'a', text: 'mine', color: 'red' }, 7, 8);
    await settle();
    expect(page.row()).toMatchObject({ text: 'mine', color: 'red' });
    done();
    await settle();
    expect(page.row()).toMatchObject({ text: 'mine', color: 'red' });
  });

  it('is not forgotten by a page that read how far it was before another moved it on', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const first = kept.open();
    await first.take('write', 'mine', 7);
    let answer = () => {};
    kept.lookAfter(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const second = kept.open();
    const restored = second.writes.restore();
    await settle();
    // Something else streams to the first page, which saves it, and how far the write is now.
    first.stream(at('12_0'), { id: 'a', text: 'old' });
    await settle();
    answer();
    await restored;
    await settle();
    expect(second.text()).toBe('mine');
    expect(kept.taken.size).toBe(1);
    expect(await textOffline(kept)).toBe('mine');
  });

  // An accepted limit (ADR 0002). Another device's change that streams first is as a rule older than
  // this one, which is still to come, and nothing here says that it never will: transaction ids are
  // not in the order of commits. No request in Throw answers with a transaction that never streams,
  // which `e2e/taken-changes.spec.ts` checks. If this passes, the limit is gone: make it an `it`.
  it.fails('never shows one that changed nothing over a newer change of another device', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const page = kept.open();
    await page.take('nothing', 'one', 7);
    page.writes.show('nothing');
    page.stream(at('12_0'), { id: 'a', text: 'theirs' }, 8);
    await settle();
    expect(page.text()).toBe('theirs');
  });

  it('shows one that another page saved the rows of just after this one read them', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const first = kept.open();
    await first.take('write', 'mine', 7);
    let answer = () => {};
    kept.lookAfter(
      new Promise<void>((resolve) => {
        answer = resolve;
      }),
    );
    const second = kept.open();
    const restored = second.writes.restore();
    await settle();
    const { position } = kept.saved;
    first.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
    await settle();
    expect(kept.taken.size).toBe(0);
    // This page's rows, and what the device said of them, are from before that.
    kept.saved.position = position;
    answer();
    await restored;
    expect(second.text()).toBe('mine');
    second.stream(at('13_0'), { id: 'a', text: 'theirs' }, 7, 8);
    await settle();
    expect(second.text()).toBe('theirs');
    expect(kept.taken.size).toBe(0);
  });

  it('shows a row it made, and hides one it deleted', async () => {
    for (const [type, before, after] of [
      ['insert', null, 'mine'],
      ['delete', { id: 'a', text: 'old' }, undefined],
    ] as const) {
      const kept = device();
      Object.assign(kept.saved, { row: before, position: at('10_0') });
      await kept.open().take('w', 'mine', 7, type);
      const page = kept.open();
      await page.writes.restore();
      expect(page.text()).toBe(after);
    }
  });

  it('drops what it cannot read, and shows the rest', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kept = await closedInBetween();
    kept.taken.set('broken', '{"write":"{}"}');
    const page = kept.open();
    await page.writes.restore();
    expect(page.text()).toBe('mine');
    expect([...kept.taken.keys()]).toEqual(['w']);
  });

  it('does not wait until another tab lets go of one it cannot read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const kept = await closedInBetween();
    kept.taken.set('broken', '{"write":"{}"}');
    kept.store.forget = () => new Promise(() => {});
    const page = kept.open();
    const restored = vi.fn();
    void page.writes.restore().then(restored);
    await settle();
    expect(restored).toHaveBeenCalled();
    expect(page.text()).toBe('mine');
  });
});

describe('a change that was sent before anything was read', () => {
  /** A device that has synced nothing yet, whose first page had the server take these. */
  async function early(
    ...changes: [text: string, txid: number, type?: 'insert' | 'update' | 'delete'][]
  ) {
    const kept = device();
    kept.saved.row = null;
    const page = kept.open();
    for (const [text, txid, type] of changes) await page.take(`w${txid}`, text, txid, type);
    return { kept, page };
  }

  it('shows on a page that opens offline, and on each one after it', async () => {
    const { kept } = await early(['mine', 7, 'insert']);
    expect(await textOffline(kept)).toBe('mine');
    await settle();
    expect(await textOffline(kept)).toBe('mine');
    expect(kept.taken.size).toBe(1);
  });

  it('shows with the edits made to it since', async () => {
    const { kept } = await early(['mine', 7, 'insert'], ['mine, edited', 8]);
    expect(await textOffline(kept)).toBe('mine, edited');
  });

  it('does not show once it was deleted', async () => {
    const { kept } = await early(['mine', 7, 'insert'], ['mine', 8, 'delete']);
    expect(await textOffline(kept)).toBeUndefined();
  });

  it('leaves it to a row whose place in the log is lost, which may be newer', async () => {
    const { kept } = await early(['mine', 7]);
    // Another tab saved it, and then gave up on the log.
    kept.saved.row = { id: 'a', text: 'newer' };
    expect(await textOffline(kept)).toBe('newer');
  });

  it.each([
    ['is taken after', false],
    ['is taken before', true],
  ])('stays when the first snapshot is from before it, and it %s that comes', async (_, first) => {
    const kept = device();
    kept.saved.row = null;
    const page = kept.open();
    const sentAt = await page.writes.placeOf('notes');
    expect(sentAt).toBeNull();
    const take = () =>
      page.writes.take('w', [{ mutation: page.mutation('mine', 'insert'), txid: 7, sentAt }]);
    if (first) await take();
    page.stream(at('0_0'), null);
    if (!first) await take();
    page.writes.show('w');
    await settle();
    expect(page.text()).toBe('mine');
    expect(kept.taken.size).toBe(1);
    expect(await textOffline(kept)).toBe('mine');
    // By now its place is known: it is not shown over what was saved after it.
    page.stream(at('12_0'), { id: 'a', text: 'theirs, after' }, 7, 8);
    await settle();
    expect(page.text()).toBe('theirs, after');
    expect(kept.taken.size).toBe(0);
  });

  it('stays through a snapshot from before it that a later page reads', async () => {
    const { kept } = await early(['mine', 7, 'insert']);
    const page = kept.open();
    await page.writes.restore();
    page.stream(at('0_0'), null, 6);
    await settle();
    expect(page.text()).toBe('mine');
    expect(await textOffline(kept)).toBe('mine');
  });

  it('stays when the log starts again before it has come', async () => {
    const { kept, page } = await early(['mine', 7, 'insert']);
    page.writes.show('w7');
    page.stream(at('0_0'), null);
    await settle();
    page.stream(at('0_0', 'other'), null);
    await settle();
    expect(page.text()).toBe('mine');
    expect(await textOffline(kept)).toBe('mine');
    page.stream(at('5_0', 'other'), { id: 'a', text: 'mine' }, 7);
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it('leaves it to rows that another tab saved, which may be newer', async () => {
    const { kept } = await early(['mine', 7, 'insert']);
    Object.assign(kept.saved, { row: { id: 'a', text: 'newer' }, position: at('12_0') });
    expect(await textOffline(kept)).toBe('newer');
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it('shows a row that those another tab saved do not have', async () => {
    const { kept } = await early(['mine', 7, 'insert'], ['mine, edited', 8]);
    kept.saved.position = at('0_0');
    expect(await textOffline(kept)).toBe('mine, edited');
    expect(kept.taken.size).toBe(2);
  });

  it('does not bring back a row that was deleted since, once the stream says so', async () => {
    const { kept } = await early(['mine', 7, 'insert']);
    // Another tab saved that it was made and deleted.
    kept.saved.position = at('12_0');
    const page = kept.open();
    await page.writes.restore();
    page.stream(at('12_0'), null);
    await settle();
    expect(page.text()).toBeUndefined();
    expect(kept.taken.size).toBe(0);
  });

  it('takes the place of the rows another tab has saved by then', async () => {
    const kept = device();
    kept.saved.row = null;
    const page = kept.open();
    Object.assign(kept.saved, { row: { id: 'a', text: 'old' }, position: at('10_0') });
    await page.take('w', 'mine', 7);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('leaves it to the rows of a log this page did not read from its start', async () => {
    const { kept, page } = await early(['mine', 7, 'insert']);
    page.writes.show('w7');
    // Another tab saved them, and this one goes on from there.
    Object.assign(kept.saved, { row: { id: 'a', text: 'newer' }, position: at('12_0') });
    await page.restart();
    page.stream(at('13_0'), { id: 'a', text: 'newer' }, 9);
    await settle();
    expect(page.text()).toBe('newer');
    expect(kept.taken.size).toBe(0);
  });

  it('gives up on one that never comes', async () => {
    const { kept, page } = await early(['mine', 7, 'insert']);
    page.writes.show('w7');
    page.stream(at('0_0'), null);
    await settle();
    expect(page.text()).toBe('mine');
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    page.stream(at('0_0'), null);
    await settle();
    expect(page.text()).toBeUndefined();
    expect(kept.taken.size).toBe(0);
  });

  it('ends with the first snapshot if the server only may have made it', async () => {
    const kept = device();
    const page = kept.open();
    await page.take('w', 'mine', 7, 'update', true);
    page.writes.show('w');
    page.stream(at('11_0'), { id: 'a', text: 'theirs' }, 8);
    await settle();
    expect(page.text()).toBe('theirs');
    expect(kept.taken.size).toBe(0);
  });
});

it('keeps its place in the log of the saved rows while those of another cannot be saved', async () => {
  const kept = await closedInBetween();
  kept.failSaves();
  const page = kept.open();
  await page.writes.restore();
  page.stream(at('0_0', 'other'), { id: 'a', text: 'old' });
  await settle();
  expect(page.text()).toBe('mine');
  expect(await textOffline(kept)).toBe('mine');
});

it('leaves it to rows further along that its collection starts again from', async () => {
  const kept = await closedInBetween();
  const page = kept.open();
  await page.writes.restore();
  expect(page.text()).toBe('mine');
  // Another tab saved it, and a newer edit.
  Object.assign(kept.saved, { row: { id: 'a', text: 'newer' }, position: at('20_0') });
  await page.restart();
  page.stream(at('21_0'), { id: 'a', text: 'newer' }, 9);
  await settle();
  expect(page.text()).toBe('newer');
  expect(kept.taken.size).toBe(0);
});

it('is still newer than what was saved while it was on its way', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  const page = kept.open();
  await page.take('w', 'mine', 7);
  // Another row's change, or the snapshot a page starts with, streams and is saved first.
  page.stream(at('15_0'), { id: 'a', text: 'old' }, 6);
  await settle();
  const next = kept.open();
  await next.writes.restore();
  expect(next.text()).toBe('mine');
});

it('is still newer than what another tab had saved before it was sent', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  // This tab's stream is behind.
  const page = kept.open();
  kept.saved.position = at('20_0');
  await page.take('w', 'mine', 30);
  const next = kept.open();
  await next.writes.restore();
  expect(next.text()).toBe('mine');
  // Rows saved further along may be newer than it.
  kept.saved.position = at('40_0');
  const later = kept.open();
  await later.writes.restore();
  expect(later.text()).toBe('old');
});

it('takes its place from this tab when the device does not say or has another log', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  const { writes } = kept.open();
  kept.saved.position = at('20_0', 'other');
  expect(await writes.placeOf('notes')).toEqual(at('10_0'));
  kept.saved.position = at('20_0');
  let answer = () => {};
  kept.lookAfter(
    new Promise<void>((resolve) => {
      answer = resolve;
    }),
  );
  const place = writes.placeOf('notes');
  await vi.advanceTimersByTimeAsync(PLACE_MS);
  expect(await place).toEqual(at('10_0'));
  // The next request does not wait as long again.
  expect(await writes.placeOf('notes')).toEqual(at('10_0'));
  answer();
  await settle();
  expect(await writes.placeOf('notes')).toEqual(at('20_0'));
});

it('is kept once for all of its changes as the log goes on', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  const page = kept.open();
  const take = vi.spyOn(kept.store, 'take');
  const revise = vi.spyOn(kept.store, 'revise');
  await page.writes.take(
    'w',
    ['one', 'two', 'three'].map((text) => ({
      mutation: page.mutation(text),
      txid: 7,
      sentAt: at('10_0'),
    })),
  );
  expect(take).toHaveBeenCalledTimes(1);
  page.stream(at('15_0'), { id: 'a', text: 'old' }, 6);
  await settle();
  expect(take).toHaveBeenCalledTimes(1);
  expect(revise).toHaveBeenCalledTimes(1);
  const next = kept.open();
  await next.writes.restore();
  expect(next.text()).toBe('three');
});

it('covers no other field that another device changed in the meantime', async () => {
  const kept = await closedInBetween();
  Object.assign(kept.saved, { row: { id: 'a', text: 'old', color: 'blue' } });
  const page = kept.open();
  await page.writes.restore();
  expect(page.row()).toMatchObject({ text: 'mine', color: 'blue' });
  page.stream(at('11_0'), { id: 'a', text: 'old', color: 'red' }, 6);
  await settle();
  expect(page.row()).toMatchObject({ text: 'mine', color: 'red' });
});

it('shows a change to a row that is on its way back too', async () => {
  const kept = device();
  Object.assign(kept.saved, { row: null, position: at('10_0') });
  const first = kept.open();
  await first.take('made', 'one', 7, 'insert');
  await first.take('edited', 'two', 8);
  const page = kept.open();
  await page.writes.restore();
  expect(page.text()).toBe('two');
  page.stream(at('11_0'), { id: 'a', text: 'one' }, 7);
  await settle();
  expect(page.text()).toBe('two');
  page.stream(at('12_0'), null, 8, 9);
  await settle();
  expect(page.text()).toBeUndefined();
  expect(kept.taken.size).toBe(0);
});

it('waits for a slow database, and leaves it to the next page if that fails', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const kept = await closedInBetween();
  let answer = () => {};
  kept.lookAfter(
    new Promise<void>((resolve) => {
      answer = resolve;
    }),
  );
  const slow = kept.open();
  const restored = slow.writes.restore();
  await vi.advanceTimersByTimeAsync(LOOK_MS);
  await restored;
  expect(slow.text()).toBe('old');
  expect(kept.taken.size).toBe(1);
  answer();
  await settle();
  expect(slow.text()).toBe('mine');

  const broken = Promise.reject(new Error('SQLite'));
  broken.catch(() => {});
  kept.lookAfter(broken);
  const failing = kept.open();
  await failing.writes.restore();
  expect(failing.text()).toBe('old');
  expect(kept.taken.size).toBe(1);
});

it('keeps one that another log took over from until that log is saved', async () => {
  const kept = await closedInBetween();
  kept.failSaves();
  const page = kept.open();
  await page.writes.restore();
  page.stream(at('0_inf', 'other'), { id: 'a', text: 'theirs' }, 7);
  await settle();
  expect(page.text()).toBe('theirs');
  expect(kept.taken.size).toBe(1);
});

it('keeps its place in a new log when the save of an earlier one ends late', async () => {
  const kept = await closedInBetween();
  const page = kept.open();
  await page.writes.restore();
  const saves: (() => void)[] = [];
  vi.spyOn(page.log, 'saved').mockImplementation(
    () => new Promise((resolve) => void saves.push(resolve)),
  );
  const theirs = { id: 'a', text: 'theirs, before' };
  page.stream(at('1_0', 'other'), theirs, 4);
  await settle();
  const first = saves.splice(0);
  page.stream(at('2_0', 'other'), theirs, 5);
  await settle();
  for (const end of first) end();
  await settle();
  page.stream(at('3_0', 'other'), theirs, 6);
  await settle();
  for (const end of saves) end();
  await settle();
  expect(await textOffline(kept)).toBe('mine');
});

it('keeps one whose rows streamed but could not be saved, for the next page', async () => {
  const kept = await closedInBetween();
  kept.failSaves();
  const page = kept.open();
  await page.writes.restore();
  page.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
  await settle();
  expect(kept.taken.size).toBe(1);
  const next = kept.open();
  await next.writes.restore();
  expect(next.text()).toBe('mine');
});

it('says when it could not keep one, and still shows it on this page', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  kept.store.take = async () => {
    throw new DOMException('Full', 'QuotaExceededError');
  };
  const page = kept.open();
  expect(await page.take('w', 'mine', 7)).toBe(false);
  page.writes.show('w');
  expect(page.text()).toBe('mine');
});

it('is followed on after its collection stopped and started again', async () => {
  const kept = await closedInBetween();
  const page = kept.open();
  await page.writes.restore();
  await page.restart();
  await settle();
  expect(page.text()).toBe('mine');
  expect(kept.taken.size).toBe(1);
  page.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
  await settle();
  expect(page.text()).toBe('mine');
  expect(kept.taken.size).toBe(0);
});

it('ends one that the server made by itself as soon as the log goes on', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  await kept.open().take('w', 'mine', 7, 'update', true);
  const page = kept.open();
  await page.writes.restore();
  expect(page.text()).toBe('mine');
  // Its transaction found nothing to change here, and will never stream.
  page.stream(at('11_0'), { id: 'a', text: 'theirs' }, 8);
  await settle();
  expect(page.text()).toBe('theirs');
  expect(kept.taken.size).toBe(0);
});

it('knows what it has taken, and which rows wait for their change', async () => {
  const kept = device();
  kept.saved.position = at('10_0');
  const page = kept.open();
  await page.take('w', 'mine', 7);
  expect([page.writes.hasTaken('w'), page.writes.hasTaken('x')]).toEqual([true, false]);
  expect([page.writes.isWaiting('a'), page.writes.isWaiting('b')]).toEqual([true, false]);
  page.stream(at('12_0'), { id: 'a', text: 'mine' }, 7);
  await settle();
  expect(page.writes.isWaiting('a')).toBe(false);
  expect(page.writes.hasTaken('w')).toBe(true);
  // The rest of this one failed.
  await page.writes.take('part', [], false);
  expect(page.writes.hasTaken('part')).toBe(false);
});

describe('a write that two open tabs follow', () => {
  const theirs = { id: 'a', text: 'theirs, before' };

  /** Two tabs that follow the write an earlier page left. */
  async function twoTabs() {
    const kept = await closedInBetween();
    const tabs = [kept.open(), kept.open()] as const;
    for (const { writes } of tabs) await writes.restore();
    return { kept, tabs };
  }
  const places = (kept: ReturnType<typeof device>, id = 'w') =>
    (JSON.parse(kept.taken.get(id) ?? '{"sent":[]}').sent as { sentAt: LogPosition }[]).map(
      ({ sentAt }) => sentAt,
    );

  it.each([
    ['first', '12_0', '11_0'],
    ['last', '11_0', '12_0'],
  ])('keeps the later place when that is kept %s', async (_, one, other) => {
    const { kept, tabs } = await twoTabs();
    tabs[0].stream(at(one), theirs, 6);
    await settle();
    expect(await textOffline(kept)).toBe('mine');
    tabs[1].stream(at(other), theirs, 6);
    // The device keeps the rows that are further along (`saveInOrder`).
    kept.saved.position = at('12_0');
    await settle();
    expect(places(kept)).toEqual([at('12_0')]);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('keeps the later place of each change when each tab is ahead on another', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    const [one, other] = [kept.open(), kept.open()];
    // As two collections would have it, whose logs each tab reads on its own.
    const changes = (page: typeof one, first: string, second: string) =>
      [first, second].map((offset, index) => ({
        mutation: page.mutation(`change ${index}`),
        txid: 7 + index,
        sentAt: at(offset),
      }));
    await one.writes.take('w', changes(one, '14_0', '10_0'));
    const value = kept.taken.get('w') ?? '';
    // The other tab reads it with these places, and follows it from there.
    kept.taken.set(
      'w',
      JSON.stringify({
        ...JSON.parse(value),
        sent: [
          { txid: 7, sentAt: at('10_0') },
          { txid: 8, sentAt: at('13_0') },
        ],
      }),
    );
    await other.writes.restore();
    kept.taken.set('w', value);
    // Both changes are of one log here, so this moves the first of them on, and not the second.
    other.stream(at('12_0'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('14_0'), at('13_0')]);
  });

  it('keeps a place in the log of the saved rows over one in the log before it', async () => {
    const { kept, tabs } = await twoTabs();
    tabs[0].stream(at('3_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('3_0', 'new')]);
    const saved = { ...kept.saved };
    // The other tab still reads the old log, whose offsets are higher.
    tabs[1].stream(at('20_0'), theirs, 6);
    Object.assign(kept.saved, saved);
    await settle();
    expect(places(kept)).toEqual([at('3_0', 'new')]);
    expect(await textOffline(kept)).toBe('mine');
    // It comes to the new one too, but not as far.
    tabs[1].stream(at('2_0', 'new'), theirs, 6);
    Object.assign(kept.saved, saved);
    await settle();
    expect(places(kept)).toEqual([at('3_0', 'new')]);
    tabs[1].stream(at('4_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('4_0', 'new')]);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('replaces a place in the old log, however far along that is', async () => {
    const { kept, tabs } = await twoTabs();
    tabs[0].stream(at('20_0'), theirs, 6);
    await settle();
    tabs[1].stream(at('3_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('3_0', 'new')]);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('puts right a place that was kept in a log the saved rows are not in', async () => {
    const { kept, tabs } = await twoTabs();
    tabs[0].stream(at('3_0', 'new'), theirs, 6);
    await settle();
    // Another tab was late to keep the place it had before these rows were saved.
    const value = JSON.parse(kept.taken.get('w') ?? '');
    value.sent[0].sentAt = at('9_0', 'between');
    kept.taken.set('w', JSON.stringify(value));
    tabs[0].stream(at('4_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('4_0', 'new')]);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('keeps what is there when the device does not say which log its rows are in', async () => {
    const { kept, tabs } = await twoTabs();
    const failed = Promise.reject(new Error('No answer'));
    failed.catch(() => {});
    kept.lookAfter(failed);
    tabs[0].stream(at('3_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('10_0')]);
    kept.lookAfter(Promise.resolve());
    tabs[0].stream(at('4_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('4_0', 'new')]);
  });

  it('does not come back once a tab has forgotten it', async () => {
    const { kept, tabs } = await twoTabs();
    tabs[0].stream(at('13_0'), { id: 'a', text: 'theirs, after' }, 7, 8);
    const saved = { ...kept.saved };
    await settle();
    expect(kept.taken.size).toBe(0);
    tabs[1].stream(at('11_0'), theirs, 6);
    Object.assign(kept.saved, saved);
    await settle();
    expect(kept.taken.size).toBe(0);
    expect(await textOffline(kept)).toBe('theirs, after');
  });

  it('does not put back a place in a log that another tab has moved on from meanwhile', async () => {
    const { kept, tabs } = await twoTabs();
    const { revise } = kept.store;
    let comparisons = 0;
    kept.store.revise = async (...asked) => {
      comparisons += 1;
      // The first tab has heard which log the saved rows are in, and then another log takes over.
      if (comparisons === 2) {
        const value = JSON.parse(kept.taken.get('w') ?? '');
        value.sent[0].sentAt = at('1_0', 'newest');
        kept.taken.set('w', JSON.stringify(value));
        kept.saved.position = at('1_0', 'newest');
      }
      return revise(...asked);
    };
    tabs[0].stream(at('3_0', 'new'), theirs, 6);
    await settle();
    expect(comparisons).toBeGreaterThan(1);
    expect(places(kept)).toEqual([at('1_0', 'newest')]);
    expect(await textOffline(kept)).toBe('mine');
  });

  it('has its place compared though the device does not give the rows of another change', async () => {
    const kept = device();
    kept.saved.position = at('10_0');
    kept.unread.add('others');
    const page = kept.open();
    const sentAt = at('10_0');
    await page.writes.take('w', [
      { mutation: page.mutation('mine'), txid: 7, sentAt },
      { mutation: page.otherMutation(), txid: 7, sentAt },
    ]);
    page.stream(at('3_0', 'new'), theirs, 6);
    await settle();
    expect(places(kept)).toEqual([at('3_0', 'new'), at('10_0')]);
  });

  /** One tab has read on to this place, and the other goes on from the rows that the first saved. */
  async function lostByOne(place: LogPosition) {
    const { kept, tabs } = await twoTabs();
    tabs[1].stream(place, theirs, 6);
    await settle();
    expect(places(kept)).toEqual([place]);
    // It cannot tell whether these rows have the write.
    await tabs[0].restart();
    tabs[0].stream(place, theirs);
    await settle();
    expect(tabs[0].text()).toBe('theirs, before');
    return { kept, tabs };
  }
  const further: [string, LogPosition][] = [
    ['further along', at('14_0')],
    ['in another log', at('3_0', 'new')],
  ];

  it.each(further)('stays when one loses track of it while the other is %s', async (_, place) => {
    const { kept, tabs } = await lostByOne(place);
    expect(places(kept)).toEqual([place]);
    expect(await textOffline(kept)).toBe('mine');
    tabs[1].stream(at('20_0', place.handle), { id: 'a', text: 'mine' }, 7);
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it.each(further)('is dropped by the next page if nobody follows it %s', async (_, place) => {
    const { kept } = await lostByOne(place);
    // The tab that followed it has closed, and the one that lost it saves the rows with a newer change.
    Object.assign(kept.saved, {
      row: { id: 'a', text: 'theirs, after' },
      position: at('20_0', place.handle),
    });
    expect(kept.taken.size).toBe(1);
    expect(await textOffline(kept)).toBe('theirs, after');
    await settle();
    expect(kept.taken.size).toBe(0);
  });

  it('is given up in the end by a page that finds one left this way', async () => {
    const { kept } = await lostByOne(at('14_0'));
    expect(kept.taken.size).toBe(1);
    const page = kept.open();
    await page.writes.restore();
    page.stream(at('15_0'), theirs);
    await vi.advanceTimersByTimeAsync(GIVE_UP_MS);
    page.stream(at('16_0'), theirs);
    await settle();
    expect(page.text()).toBe('theirs, before');
    expect(kept.taken.size).toBe(0);
  });

  it('leaves what it cannot read as it is', async () => {
    const { kept, tabs } = await twoTabs();
    kept.taken.set('w', '{"write":"{}"}');
    tabs[0].stream(at('11_0'), theirs, 6);
    await settle();
    expect(kept.taken.get('w')).toBe('{"write":"{}"}');
  });
});

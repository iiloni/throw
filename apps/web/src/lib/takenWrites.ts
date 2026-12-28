import { type OfflineTransaction, TransactionSerializer } from '@tanstack/offline-transactions';
import { createTransaction, type PendingMutation, type Transaction } from '@tanstack/react-db';
import { z } from 'zod';
import { isPast, type LogPosition, logPositionSchema, type ShapeLogs } from './shapeLog';

/**
 * Writes the server has taken, but whose rows this device has not both streamed back and saved.
 * They have left the outbox, so that no page sends them again. Without them a page that opens
 * offline would show the rows from before, and the next edit of a field that is saved whole would
 * put the older value over what the server has.
 *
 * One is never shown over anything newer. Electric's log is in the order of commits, so whatever
 * the device had read of it before it sent the write is older than the write, and so is whatever
 * streams before the write itself. A page shows a write that an earlier one left only when its
 * rows were saved no further along the log than that. If it cannot tell, a row it has stands, and
 * one it lacks shows.
 *
 * Only the fields a change set are shown over the row, as the server did it: another device may
 * have changed the others in the meantime.
 */

/** One change the server has taken. */
export type TakenMutation = {
  /**
   * Its `changes` must name every field the server was sent, or for an insert those that replace
   * the ones of a row that is there already.
   */
  mutation: PendingMutation;
  /** The transaction the server made of it. */
  txid: number;
  /**
   * How far this device had read the collection's log without it: as it was sent, or since. Of one
   * that the server had from an earlier try, before that try: it may have streamed since. Null when it
   * had read nothing yet, or could not say.
   */
  sentAt: LogPosition | null;
  /**
   * Whether the server makes this change by itself, as part of another. It may find nothing to
   * change then, and `txid` never streams, so this one ends as soon as the log goes on.
   */
  implied?: boolean;
};

/** Where taken writes are kept: beside the outbox, so that one leaves it as the other gets it. */
export interface TakenStore {
  /** Keeps the write and takes it out of the outbox. Rejects if it could not be kept. */
  take: (id: string, value: string) => Promise<void>;
  /**
   * Keeps what `revise` makes of what is kept of the write, or forgets it for null, with no other
   * tab in between. Does nothing once the write is forgotten.
   */
  revise: (id: string, revise: (value: string) => string | null) => Promise<void>;
  all: () => Promise<{ id: string; value: string }[]>;
  /** What is kept of one write, or null once it is forgotten. */
  get: (id: string) => Promise<string | null>;
  /** Forgets the write, or if `value` is given, only while that is still what is kept of it. */
  forget: (id: string, value?: string) => Promise<void>;
}

/** The device's saved rows. */
export interface SavedRows {
  /**
   * How far along the log a collection's saved rows are, or null when that is not known. Rejects
   * when the device does not say, or did not give this page the rows.
   */
  savedPosition: (collectionId: string) => Promise<LogPosition | null>;
  /** Whether this page has streamed rows of a collection that it could not save. */
  isBehind: (collectionId: string) => boolean;
}

type Streamed = { utils: { awaitTxId: (txid: number, timeout: number) => Promise<boolean> } };

type Held = TakenMutation & {
  shown: boolean;
  over: boolean;
  /** It is over because it streamed, or a later change to its row did. */
  streamed: boolean;
  onEnd: () => void;
};
type Entry = {
  held: Held[];
  kept: Promise<void>;
  /** An earlier page or another tab had the server take it. */
  isLeft: boolean;
  keepingAgain?: boolean;
};
/** What is drawn over a row, and what it was made from. */
type Overlay = { transaction: Transaction; row: object | undefined; from: Held[] };

/** The longest a timer runs. */
export const FOREVER = 2 ** 31 - 1;
/** How long a stream that has caught up may go on without the write before it is given up. */
export const GIVE_UP_MS = 30_000;
/** How long a page that opens waits to learn how far its saved rows are. */
export const LOOK_MS = 5000;
/** How long a write waits to be sent for the same. */
export const PLACE_MS = 1000;

const keptSchema = z.object({
  write: z.string(),
  sent: z.array(
    z.object({
      txid: z.number(),
      sentAt: logPositionSchema.nullable(),
      implied: z.boolean().optional(),
    }),
  ),
});

/** The id of the transaction that shows a row's changes. */
export const overlayId = (globalKey: string) => `taken:${globalKey}`;

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve));

export class TakenWrites {
  private readonly entries = new Map<string, Entry>();
  /** By the key TanStack DB gives a row across collections. */
  private readonly overlays = new Map<string, Overlay>();
  private readonly serializer: TransactionSerializer;
  private readonly taken = new Set<string>();
  private readonly forgotten = new Set<string>();
  /** Collections whose saved position the device is slow to say. */
  private readonly slow = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly logs: ShapeLogs,
    collections: ConstructorParameters<typeof TransactionSerializer>[0],
    /** Null where rows or writes do not outlive the page: there is nothing to keep then. */
    private readonly device: { store: TakenStore; rows: SavedRows } | null,
    /** What the server sets on a row by itself, along with a change to it. */
    private readonly derive: (collectionId: string, row: object) => object = (_, row) => row,
  ) {
    this.serializer = new TransactionSerializer(collections);
  }

  /**
   * How far the collection's log had been read before a write that is sent after this. Another tab
   * may have saved more of it than this one has streamed. A later page finds those rows, which are
   * older than the write too.
   */
  async placeOf(collectionId: string): Promise<LogPosition | null> {
    const { device, slow } = this;
    const streamed = await this.logs.of(collectionId).positionNow();
    if (!device || slow.has(collectionId)) return streamed;
    const asking = device.rows.savedPosition(collectionId).catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tooLong = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        // Not asked again before it answers, or each request of a large write would wait as long.
        slow.add(collectionId);
        void asking.then(() => slow.delete(collectionId));
        resolve(null);
      }, PLACE_MS);
    });
    const saved = await Promise.race([asking, tooLong]);
    clearTimeout(timer);
    if (!streamed) return saved;
    const isFurther = saved?.handle === streamed.handle && isPast(saved.offset, streamed.offset);
    return isFurther ? saved : streamed;
  }

  /**
   * Whether the write is now on the device, and out of the outbox. It is not `whole` when it is the
   * part the server took of one that failed, which has an id of its own.
   */
  async take(id: string, mutations: readonly TakenMutation[], whole = true) {
    const { device } = this;
    if (whole) this.taken.add(id);
    const kept = device
      ? // In a promise, so that what cannot be written down is only not kept.
        Promise.resolve().then(() => device.store.take(id, this.serialize(id, mutations)))
      : Promise.reject(new Error('Nothing is kept on this device.'));
    this.hold(id, mutations, kept);
    return kept.then(
      () => true,
      () => false,
    );
  }

  /** Whether this page had the server take the whole write. */
  hasTaken(id: string) {
    return this.taken.has(id);
  }

  /** Whether the rows of the write, or of the part of one, are saved, so that no page needs it any more. */
  isForgotten(id: string) {
    return this.forgotten.has(id);
  }

  /** Whether a change to the row is still on its way back. */
  isWaiting(key: string) {
    return [...this.entries.values()].some(({ held }) =>
      held.some(({ over, mutation }) => !over && String(mutation.key) === key),
    );
  }

  /**
   * Whether a write that an earlier page or another tab left shows over the collection's rows. What
   * has streamed can be newer, also once the collection is ready: it is so before it says which
   * transactions it has. Ends with the write (`follow`), so for one that never streams as well, or
   * once the row shows if that waits for another write to be sent.
   */
  isCovered(id: string) {
    return [...this.entries.values()].some(
      ({ held, isLeft }) =>
        isLeft &&
        held.some(
          (each) =>
            each.shown && collectionId(each) === id && (!each.over || isRowWaiting(each.mutation)),
        ),
    );
  }

  /** Calls back when `isCovered` may have changed. */
  onCovered(listener: () => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  private noteCovered() {
    for (const listener of this.listeners) listener();
  }

  /** The changes that show now, over the rows and under every write that is not sent yet. */
  shown(): Transaction[] {
    return [...this.overlays.values()].map(({ transaction }) => transaction);
  }

  /** Shows what is still on its way back, for when the write's own transaction ends before it. */
  show(id: string) {
    const held = this.entries.get(id)?.held ?? [];
    for (const each of held) each.shown = true;
    for (const each of held) this.draw(each);
    this.noteCovered();
  }

  /**
   * Shows the writes that earlier pages or other tabs left, and forgets those that the saved rows
   * may already have (`isNewer`). Rejects when they cannot be read. Where the device is slow to say
   * how far its rows are, a write is decided on later, and if it cannot say, by the next page.
   * `onShown` is called each time one may have come to show under writes that are not sent yet.
   */
  async restore(onShown = () => {}, patience = LOOK_MS) {
    const { device } = this;
    if (!device) return;
    const left = (await device.store.all()).filter(({ id }) => !this.entries.has(id));
    const positions = new Map<string, Promise<LogPosition | null>>();
    const savedPosition = (id: string) => {
      // Read after the rows are in the collection. Other tabs save too: read before, it could
      // fall short of the rows on screen.
      const position =
        positions.get(id) ?? this.logs.of(id).hydrated.then(() => device.rows.savedPosition(id));
      positions.set(id, position);
      return position;
    };
    const deciding = left.map(async ({ id, value: found }) => {
      const read = this.parse(found);
      // The start does not wait for this, as another tab can be at the same.
      if (!read) return void device.store.forget(id).catch(() => {});
      // One that nothing uses yet has not read the device's rows.
      for (const { mutation } of read) mutation.collection.startSyncImmediate();
      const saved = await Promise.all(read.map((each) => savedPosition(collectionId(each))));
      // Another tab that follows it may have moved it along with the rows since it was read. One it
      // has forgotten since is shown as it was found: this page's rows may be from before that.
      const value = (await device.store.get(id)) ?? found;
      // This page took it or read it meanwhile.
      if (this.entries.has(id)) return;
      const mutations = value === found ? read : this.parse(value);
      if (!mutations) return;
      this.hold(id, mutations, Promise.resolve(), value, (index) => {
        const mutation = mutations[index];
        return mutation !== undefined && this.isNewer(mutation, saved[index] ?? null);
      });
      // What this page has streamed already is over by then.
      await nextTask();
      this.show(id);
      onShown();
    });
    const decided = Promise.allSettled(deciding).then((results) => {
      for (const result of results)
        if (result.status === 'rejected')
          console.warn('A change the server has waits for the next page.', result.reason);
    });
    await Promise.race([decided, new Promise((resolve) => setTimeout(resolve, patience))]);
  }

  /**
   * Whether a change shows over the rows the device saved at this position. Where its place in their
   * log is not known, a row that is there may have it, and be newer still. One that is not there
   * has most likely yet to come. If it was deleted since instead, the stream says so.
   */
  private isNewer(change: TakenMutation, position: LogPosition | null) {
    const { collection, key } = change.mutation;
    return isAfter(change.sentAt, position) ?? !this.streamedRow(collection, key);
  }

  private hold(
    id: string,
    mutations: readonly TakenMutation[],
    kept: Promise<void>,
    found?: string,
    isNewest: (index: number) => boolean = () => true,
  ) {
    const held = mutations.map((mutation, index) => ({
      ...mutation,
      shown: false,
      over: !isNewest(index),
      streamed: false,
      onEnd: () => {},
    }));
    const entry: Entry = { held, kept, isLeft: found !== undefined };
    kept.catch(() => {});
    this.entries.set(id, entry);
    // What the saved rows seem to have is forgotten only as it was found: a tab that still follows it
    // may move it further along.
    void this.release(id, entry, held.every(({ over }) => over) ? found : undefined);
  }

  /** Forgets the write once each of its changes is over and no later page needs to show it. */
  private async release(id: string, entry: Entry, found?: string) {
    const done = await Promise.all(
      entry.held.map((each) => each.over || this.follow(each, () => this.keepAgain(id, entry))),
    );
    if (this.entries.get(id) === entry) this.entries.delete(id);
    if (!done.every(Boolean)) return;
    // The device may only now have room for it.
    this.forgotten.add(id);
    const forget = () =>
      found === undefined
        ? this.device?.store.revise(id, (value) => (isFurther(value, entry.held) ? value : null))
        : this.device?.store.forget(id, found);
    // Also if it could not be kept at first: it can have been since (`FinishedWrites`).
    await entry.kept
      .catch(() => {})
      .then(forget)
      .catch(() => {});
  }

  /**
   * Keeps how far the log was read without it. What is kept already is right too, but can be
   * earlier. It can also be later, as another tab that follows the write keeps its own places.
   */
  private keepAgain(id: string, entry: Entry) {
    // Each of its changes asks for this as the log goes on. Once does for all of them.
    if (entry.keepingAgain) return;
    entry.keepingAgain = true;
    entry.kept = entry.kept
      .catch(() => {})
      .then(nextTask)
      .then(() => {
        entry.keepingAgain = false;
        return this.keepPlaces(id, entry.held).catch(() => {});
      });
  }

  private async keepPlaces(id: string, held: readonly Held[]) {
    const { device } = this;
    if (!device) return;
    let compared: string | undefined;
    let savedLogs = new Map<string, string | undefined>();
    for (;;) {
      const undecided = new Set<string>();
      let isDecided = false;
      await device.store.revise(id, (value) => {
        // Another tab that kept its place since may have saved the rows of yet another log before it.
        isDecided = value === compared;
        compared = withPlaces(value, held, isDecided ? savedLogs : new Map(), undecided);
        return compared;
      });
      if (isDecided || undecided.size === 0) return;
      // Read before the comparison, and not in it: the rows are in another database. A tab that has
      // saved those of another log, but not kept its place yet, puts that right as it does.
      savedLogs = new Map(
        await Promise.all(
          [...undecided].map(async (each) => {
            // One collection whose rows the device does not give must not keep the others from this.
            const saved = await device.rows.savedPosition(each).catch(() => null);
            return [each, saved?.handle] as const;
          }),
        ),
      );
    }
  }

  /**
   * Follows a change until its transaction has streamed, or until nobody can tell whether it has.
   * True when the rows that take its place are saved on the device.
   */
  private async follow(held: Held, onAdvanced: () => void): Promise<boolean> {
    const id = collectionId(held);
    const stream = this.logs.of(id);
    let caughtUpAt: number | null = null;
    let streamed = false;
    let unfollow = () => {};
    const arrived = new Promise<void>((resolve) => {
      const { utils } = held.mutation.collection as unknown as Streamed;
      const wait = () => {
        utils.awaitTxId(held.txid, FOREVER).then(
          () => {
            streamed = true;
            held.streamed = true;
            this.endBefore(held);
            resolve();
          },
          // The collection has stopped. It may start again.
          () => void nextTask().then(() => held.over || wait()),
        );
      };
      wait();
    });
    const lost = new Promise<void>((resolve) => {
      const look = () => {
        const { position } = stream;
        const givenUp = caughtUpAt !== null && performance.now() - caughtUpAt >= GIVE_UP_MS;
        // It may be among what has just streamed, of which `arrived` hears within this task.
        void nextTask().then(() => {
          if (givenUp) return resolve();
          if (streamed || held.over) return;
          const { from } = stream;
          if (position && position.handle === from?.handle && !isAfter(held.sentAt, from)) {
            // The page went on from rows that may have it. If they did not, it would have streamed.
            if (caughtUpAt !== null || !this.isNewer(held, from)) return resolve();
          } else if (position && !isAfter(held.sentAt, position)) {
            // All that has streamed is older than it. So is a snapshot, which says what it has.
            if (held.implied) return resolve();
            const place = () => {
              // A later look can have found the log saved further along before this one did.
              if (held.over || isAfter(held.sentAt, position)) return;
              held.sentAt = position;
              onAdvanced();
            };
            // Its place in another log is of no use to a page that finds the rows of this one.
            if (position.handle === held.sentAt?.handle) place();
            else
              void stream.saved().then(
                () => this.device?.rows.isBehind(id) || place(),
                () => {},
              );
          }
          this.draw(held);
          // Rows wait to be shown while a write is being sent.
          stream.saved().then(
            () => this.draw(held),
            () => {},
          );
        });
      };
      unfollow = stream.onCaughtUp(() => {
        caughtUpAt ??= performance.now();
        look();
      });
      // The stream may have moved on since the write was sent.
      if (stream.position) look();
    });
    const ended = new Promise<void>((resolve) => {
      held.onEnd = resolve;
    });
    await Promise.race([arrived, lost, ended]);
    unfollow();
    this.end(held);
    try {
      await stream.saved();
    } catch {
      return false;
    } finally {
      this.noteCovered();
    }
    return !this.device?.rows.isBehind(id);
  }

  /**
   * Ends the changes to a row that the server made before one that has streamed. They have streamed
   * too, or never will: Electric leaves out a transaction that changed nothing. Followed any
   * further, one of those would take its place after newer changes and be shown over them. Two that
   * were sent at once may stream in the other order: then the row is right again a moment later.
   */
  private endBefore({ txid, mutation: { globalKey } }: Held) {
    for (const { held } of this.entries.values())
      for (const each of held)
        if (each.mutation.globalKey === globalKey && each.txid < txid) {
          each.streamed = true;
          this.end(each);
        }
  }

  /** Leaves it to the synced rows. */
  private end(held: Held) {
    if (held.over) return;
    held.over = true;
    held.onEnd();
    this.draw(held);
    this.noteCovered();
  }

  /** Draws the changes to a row over it as it is now, in the order the server made them. */
  private draw({ mutation: { collection, key, globalKey } }: Held) {
    const state = collection._state;
    const from = [...this.entries.values()]
      .flatMap(({ held }) => held)
      .filter((each) => !each.over && each.mutation.globalKey === globalKey)
      .sort((a, b) => a.txid - b.txid);
    const row = this.streamedRow(collection, key);
    const old = this.overlays.get(globalKey);
    const last = from.at(-1);
    if (!last || !from.some(({ shown }) => shown)) {
      if (!old) return;
      this.overlays.delete(globalKey);
      // Recomputed first: the collection keeps showing a completed change whose row is waiting.
      old.transaction.setState('completed');
      state.recomputeOptimisticState(true);
      state.transactions.delete(old.transaction.id);
      return;
    }
    if (old && old.row === row && old.from.length === from.length)
      if (old.from.every((each, index) => each === from[index])) return;

    let result: object | undefined = row;
    let changes = {};
    for (const { mutation } of from) {
      if (mutation.type === 'update') changes = { ...changes, ...mutation.changes };
      if (mutation.type === 'delete') result = undefined;
      // A row that is there already may hold more than the one this device made.
      else if (mutation.type === 'insert' && !result) result = mutation.modified;
      else if (result) result = this.derive(collection.id, { ...result, ...mutation.changes });
    }
    const transaction = createTransaction({
      id: overlayId(globalKey),
      autoCommit: false,
      mutationFn: async () => {},
    });
    transaction.isPersisted.promise.catch(() => {});
    // A later write that the server refuses undoes all that is pending on its row. The server has
    // these.
    transaction.rollback = () => transaction;
    // Under every write that is not sent yet.
    transaction.createdAt = new Date(-1);
    if (result !== row)
      transaction.applyMutations([
        {
          ...last.mutation,
          type: result ? (row ? 'update' : 'insert') : 'delete',
          modified: (result ?? row) as Record<string, unknown>,
          changes,
        },
      ]);
    if (old) {
      state.transactions.delete(old.transaction.id);
      old.transaction.setState('completed');
    }
    state.transactions.set(transaction.id, transaction);
    this.overlays.set(globalKey, { transaction, row, from });
    state.recomputeOptimisticState(true);
  }

  /**
   * The row as it has streamed, also while that waits for a write to be sent. A change that has
   * streamed is drawn no more, and would go from the row until then.
   */
  private streamedRow({ _state: state }: PendingMutation['collection'], key: unknown) {
    let row: object | undefined = state.syncedData.get(key);
    for (const { committed, operations } of state.pendingSyncedTransactions) {
      if (!committed) continue;
      for (const operation of operations) {
        if (operation.key !== key) continue;
        if (operation.type === 'delete') row = undefined;
        else if (operation.type === 'insert') row = operation.value;
        else row = { ...row, ...operation.value };
      }
    }
    return row;
  }

  private serialize(id: string, mutations: readonly TakenMutation[]) {
    const write: OfflineTransaction = {
      id,
      mutationFnName: '',
      mutations: mutations.map(({ mutation }) => mutation),
      keys: [],
      idempotencyKey: '',
      createdAt: new Date(0),
      retryCount: 0,
      nextAttemptAt: 0,
      version: 1,
    };
    const sent = mutations.map(({ txid, sentAt, implied }) => ({ txid, sentAt, implied }));
    return JSON.stringify({ write: this.serializer.serialize(write), sent });
  }

  private parse(value: string): TakenMutation[] | null {
    try {
      const { write, sent } = keptSchema.parse(JSON.parse(value));
      return this.serializer.deserialize(write).mutations.map((mutation, index) => {
        const place = sent[index];
        if (!place) throw new Error('A change without its transaction');
        return { mutation, ...place };
      });
    } catch (error) {
      console.warn('A change the server has could not be read.', error);
      return null;
    }
  }
}

/** Whether a change is newer than all up to a position. Undefined where its place is not known. */
const isAfter = (sentAt: LogPosition | null, position: LogPosition | null) =>
  position && sentAt?.handle === position.handle
    ? !isPast(position.offset, sentAt.offset)
    : undefined;

/**
 * What is kept of a write, with the better place of each of its changes: the one kept, which can be
 * another tab's, or this tab's. Both are right, so neither can put the change over something newer.
 * The better one is of more use to a page that opens offline, which can only compare it with the
 * rows the device has saved. In one log that is the later place. Offsets of two logs say nothing about
 * each other: there it is the place in the log of the saved rows, by collection in `savedLogs`. A
 * change whose place is in neither, or whose log is not known, stays as it is. Its collection is added
 * to `undecided`.
 */
function withPlaces(
  value: string,
  held: readonly Held[],
  savedLogs: ReadonlyMap<string, string | undefined>,
  undecided: Set<string>,
) {
  const betterOf = (kept: LogPosition | null, ours: Held) => {
    const { sentAt } = ours;
    if (!sentAt || !kept) return sentAt ?? kept;
    if (sentAt.handle === kept.handle) return isPast(sentAt.offset, kept.offset) ? sentAt : kept;
    const id = collectionId(ours);
    if (savedLogs.get(id) === sentAt.handle) return sentAt;
    undecided.add(id);
    return kept;
  };
  const read = readKept(value);
  // The next page says so, and forgets it (`parse`).
  if (!read) return value;
  const { write, sent } = read;
  const revised = sent.map((each, index) => {
    const ours = held[index];
    return ours?.txid === each.txid ? { ...each, sentAt: betterOf(each.sentAt, ours) } : each;
  });
  if (revised.every(({ sentAt }, index) => sentAt === sent[index]?.sentAt)) return value;
  return JSON.stringify({ write, sent: revised });
}

/** Null for what cannot be read. */
function readKept(value: string) {
  try {
    return keptSchema.parse(JSON.parse(value));
  } catch {
    return null;
  }
}

/**
 * Whether another tab has kept a place for a change that this one has only lost track of, and that
 * this one's does not reach. That tab still knows the change to be newer than those rows.
 */
function isFurther(value: string, held: readonly Held[]) {
  const kept = readKept(value)?.sent;
  return held.some(({ streamed, txid, sentAt }, index) => {
    const place = kept?.[index];
    if (streamed || place?.txid !== txid || !place.sentAt) return false;
    return place.sentAt.handle !== sentAt?.handle || isPast(place.sentAt.offset, sentAt.offset);
  });
}

/** Whether the row has streamed but does not show yet, as while a write is being sent. */
const isRowWaiting = ({ collection, key }: PendingMutation) =>
  collection._state.pendingSyncedTransactions.some(
    ({ committed, operations }) =>
      committed && operations.some((operation) => operation.key === key),
  );

const collectionId = ({ mutation }: TakenMutation) => mutation.collection.id;

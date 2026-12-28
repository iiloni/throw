/** The wait before the device is asked again to do what it could not, which doubles up to the longest. */
const FIRST_WAIT_MS = 1000;
const LONGEST_WAIT_MS = 60_000;

const lockPrefix = (outbox: string) => `${outbox}:finished:`;
/** What is left of this page's own, by outbox, for a browser without Web Locks. */
const ownLeft = new Map<string, ReadonlyMap<string, unknown>>();

async function heldLocks() {
  try {
    return (await navigator.locks.query()).held ?? [];
  } catch {
    // A browser without them, or an address that is not secure.
    return [];
  }
}

/**
 * The writes in an outbox that its page is done with, but could not take out. They are not unsent,
 * unless that page closes: the next one cannot tell, and sends them again.
 */
export async function finishedWrites(outbox: string): Promise<ReadonlySet<string>> {
  const prefix = lockPrefix(outbox);
  const told = (await heldLocks()).flatMap(({ name }) =>
    name?.startsWith(prefix) ? [name.slice(prefix.length)] : [],
  );
  return new Set([...told, ...(ownLeft.get(outbox)?.keys() ?? [])]);
}

interface Device {
  /**
   * Takes the writes that are `done` out of the outbox, stores the `changed` ones that still wait as
   * they are now, and keeps `records` of what the server has taken. All of it or nothing.
   */
  save: (
    done: readonly string[],
    changed: ReadonlySet<string>,
    records: ReadonlyMap<string, string>,
  ) => Promise<void>;
  /** Whether the account is signing out: nothing is stored then, and what fails is no trouble. */
  isLeaving: () => boolean;
  /** Settles once the account is neither signing out nor being counted for that. */
  untilStays: () => Promise<void>;
}

type Trouble = 'removing' | 'storing';
type Outcome = { isOut: boolean; isStored: boolean; error?: unknown };

const NONE: ReadonlySet<string> = new Set();
const NO_RECORDS: ReadonlyMap<string, string> = new Map();

/**
 * Takes the writes that are done out of the outbox, a newer one never without the older ones. A device
 * whose storage fails may keep one, which the next page then sends again. Had a newer one left before
 * it, the older would undo that on the server. While both stay they are sent in order, and the newer
 * one stands. So whatever takes a write out of the outbox, or a part of one, goes through here.
 *
 * What the device could not do is tried again with each later write, and by a timer. So is storing a
 * queued write that has changed: its older version can have what the server took of it, or was refused.
 */
export class FinishedWrites {
  /** In the order they were done. Each with what tells the other tabs that it is gone, once told. */
  private readonly left = new Map<string, (() => void) | null>();
  /** Those that are out. The outbox's library takes each out once more. */
  private readonly out = new Set<string>();
  /**
   * Queued writes that the device has an older version of. Each with a mark of its own, since one can
   * change again while it is being stored. `isLess` if the server has a part that was taken out of it.
   */
  private readonly changed = new Map<string, { isLess: boolean }>();
  /** What the server has taken and the device has yet to keep, by the write it is from. */
  private readonly records = new Map<string, Map<string, string>>();
  private last: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wait = FIRST_WAIT_MS;
  /** What the device last failed to do. */
  private readonly trouble = new Set<Trouble>();

  constructor(
    private readonly outbox: string,
    private readonly device: Device,
  ) {
    ownLeft.set(outbox, this.left);
  }

  /**
   * Takes writes out that are done, with a record of what the server took if there is one. Whether that
   * is kept: a write leaves without it if there is only room for that. What the device cannot take out
   * is tried again later.
   */
  async finish(ids: readonly string[], record?: string) {
    const { isStored } = await this.inTurn(() => {
      for (const id of ids) {
        this.changed.delete(id);
        // It may have been taken out as its user discarded it, and have got through all the same.
        if (record !== undefined) this.recordsOf(id).set(id, record);
        if (!this.out.has(id) && !this.left.has(id)) this.left.set(id, null);
      }
      return this.flush();
    });
    return isStored;
  }

  /**
   * Keeps a part of a queued write that the server has, and stores the write without it. Whether that
   * is done.
   */
  async split(id: string, part: string, record: string) {
    const { isStored } = await this.inTurn(() => {
      this.recordsOf(id).set(part, record);
      return this.flush();
    });
    return isStored;
  }

  /**
   * Changes a record that waits to be kept, or drops it for null. Whether it still waits: the device may
   * have it otherwise. In turn, so that it is not on its way there.
   */
  revise(id: string, revise: (record: string) => string | null) {
    return this.inTurn(async () => {
      for (const [write, records] of this.records) {
        const record = records.get(id);
        if (record === undefined) continue;
        const next = revise(record);
        if (next === null) records.delete(id);
        else records.set(id, next);
        if (records.size === 0) this.records.delete(write);
        return next !== null;
      }
      return false;
    });
  }

  /** Takes a write out that is not done, or rejects and leaves it as it is. */
  async takeOut(id: string) {
    const { isOut, error } = await this.inTurn(() => this.flush([id]));
    if (!isOut) throw error;
  }

  /** Has queued writes stored as they are by then, along with what is saved next. */
  noteChanged(ids: Iterable<string>, isLess = false) {
    for (const id of ids)
      if (!this.left.has(id) && !this.out.has(id))
        this.changed.set(id, { isLess: isLess || this.isLess(id) });
  }

  /** Stores queued writes as they are now, or later if the device cannot. */
  async store(ids: Iterable<string>) {
    this.noteChanged(ids);
    await this.inTurn(() => this.flush());
  }

  /**
   * Whether the device still has a queued write whole of which the server has a part. It is not to be
   * stored by itself: without that part it would no longer undo an older one that is sent again.
   */
  isLess(id: string) {
    return this.changed.get(id)?.isLess ?? false;
  }

  /** Leaves all of it to another tab, which has the outbox now and has read it, or to nobody. */
  forget() {
    for (const release of this.left.values()) release?.();
    this.left.clear();
    this.changed.clear();
    this.records.clear();
    this.stop();
  }

  private recordsOf(id: string) {
    const records = this.records.get(id) ?? new Map<string, string>();
    this.records.set(id, records);
    return records;
  }

  private inTurn<Result>(work: () => Promise<Result>) {
    const done = this.last.then(work);
    this.last = done.catch(() => {});
    return done;
  }

  private async flush(others: readonly string[] = []): Promise<Outcome> {
    const done = [...this.left.keys(), ...others];
    const changed = new Map(this.changed);
    const records = new Map([...this.records.values()].flatMap((each) => [...each]));
    const stores = changed.size + records.size > 0;
    if (done.length === 0 && !stores) {
      // What it was for may have been dropped.
      this.stop();
      return { isOut: true, isStored: true };
    }

    const outcome = await this.save(done, stores ? new Set(changed.keys()) : null, records);
    const { isOut, isStored } = outcome;
    if (isStored) {
      for (const [id, mark] of changed) if (this.changed.get(id) === mark) this.changed.delete(id);
      this.records.clear();
    }
    if (isOut)
      for (const id of done) {
        this.left.get(id)?.();
        this.left.delete(id);
        this.changed.delete(id);
        // There was no room for it. The rows bring it once they stream.
        this.records.delete(id);
        this.out.add(id);
      }
    else this.tellTabs();
    if (this.left.size + this.changed.size + this.records.size > 0) this.tryLater();
    else this.stop();
    return outcome;
  }

  /** All at once, or without what is to be stored: a full device can still take writes out. */
  private async save(
    done: readonly string[],
    changed: ReadonlySet<string> | null,
    records: ReadonlyMap<string, string>,
  ): Promise<Outcome> {
    let error: unknown;
    if (changed && !this.device.isLeaving()) {
      try {
        await this.device.save(done, changed, records);
        this.trouble.clear();
        return { isOut: true, isStored: true };
      } catch (reason) {
        error = reason;
        this.noteTrouble('storing', reason);
      }
    }
    if (done.length > 0) {
      try {
        await this.device.save(done, NONE, NO_RECORDS);
        this.trouble.delete('removing');
      } catch (reason) {
        this.noteTrouble('removing', reason);
        return { isOut: false, isStored: false, error: reason };
      }
    }
    return { isOut: true, isStored: changed === null, error };
  }

  /** Says once that the device cannot do something, until it can do that again. */
  private noteTrouble(kind: Trouble, error: unknown) {
    if (this.device.isLeaving()) return;
    if (this.trouble.size === 0)
      console.warn('The device could not save how sending a change went', error);
    this.trouble.add(kind);
  }

  /** By a Web Lock for each, which the browser lets go of with this page. */
  private tellTabs() {
    for (const [id, told] of this.left) {
      if (told) continue;
      const over = new Promise<void>((resolve) => this.left.set(id, resolve));
      navigator.locks?.request(`${lockPrefix(this.outbox)}${id}`, () => over).catch(() => {});
    }
  }

  private tryLater() {
    if (this.timer !== undefined) return;
    const timer = setTimeout(async () => {
      await this.device.untilStays();
      // What it was for may be over, and another have begun.
      if (this.timer !== timer) return;
      this.timer = undefined;
      await this.inTurn(() => this.flush());
    }, this.wait);
    this.timer = timer;
    this.wait = Math.min(this.wait * 2, LONGEST_WAIT_MS);
  }

  private stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wait = FIRST_WAIT_MS;
  }
}

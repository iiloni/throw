import type {
  LeaderElection,
  OfflineExecutor,
  OfflineTransaction,
} from '@tanstack/offline-transactions';

/** How long a tab that kept the outbox has to come back to it, as it does after a reload. */
export const RELOAD_MS = 10_000;
/**
 * How often a tab looks in that time whether the other one is back. Browsers slow down the timers
 * of a hidden page from the fifth in a row.
 */
const CHECKS = 4;
/** Tabs in line have the lock for an instant each. One that keeps the outbox has it for longer. */
const CLAIMS = 3;
const CLAIM_PAUSE_MS = 50;

/**
 * Lets one tab per user keep the outbox, by a Web Lock named after it. The library's own
 * election asks for the lock once, so when that tab closed its queued writes waited until some
 * other tab reloaded. Here every other tab stays in line for the lock, and the next one takes
 * the outbox over and sends what is left. It first gives a tab that only reloads the time to take
 * it back: offline, a tab without the outbox can neither send its queued changes nor save more.
 * A tab with something to write ends that time (`takeOver`).
 */
export class OutboxLeader implements LeaderElection {
  private leading = false;
  private readonly listeners = new Set<(isLeader: boolean) => void>();
  private readonly stop = new AbortController();
  private release: (() => void) | null = null;
  /** The time left for a reload: how to end it, and when it is known which tab has the outbox. */
  private vacancy: { end: () => void; settled: Promise<void> } | null = null;

  constructor(private readonly lockName: string) {}

  static isSupported() {
    return typeof navigator !== 'undefined' && 'locks' in navigator;
  }

  async requestLeadership(): Promise<boolean> {
    const leads = await this.claim();
    if (!leads) this.waitInLine();
    return leads;
  }

  /** Whether the tab with the outbox has gone, and this one leaves it the time to come back. */
  isVacant() {
    return this.vacancy !== null;
  }

  /** Has the outbox now rather than after the wait, unless another tab has it already. */
  async takeOver() {
    this.vacancy?.end();
    await this.vacancy?.settled;
  }

  /** Takes the lock if no tab has it, and keeps it. */
  private claim(): Promise<boolean> {
    return new Promise((resolve) => {
      navigator.locks
        .request(this.lockName, { ifAvailable: true }, (lock) => {
          if (!lock || this.stop.signal.aborted) {
            resolve(false);
            return;
          }
          this.leading = true;
          resolve(true);
          return this.hold();
        })
        .catch(() => resolve(false));
    });
  }

  /** As `claim`, but not put off by another tab in line that has the lock just then. */
  private async claimFromLine() {
    for (let left = CLAIMS; left > 0; left--) {
      if (await this.claim()) return true;
      if (left > 1) await new Promise((resolve) => setTimeout(resolve, CLAIM_PAUSE_MS));
    }
    return false;
  }

  private waitInLine() {
    const { signal } = this.stop;
    if (signal.aborted) return;
    navigator.locks
      // Its turn comes when the tab with the outbox closes or reloads. Keeping the lock through
      // the wait would keep that tab from having it back.
      .request(this.lockName, { signal }, () => {
        let end = () => {};
        const ended = new Promise<boolean>((resolve) => {
          end = () => resolve(true);
        });
        const settled = Promise.race([ended, this.staysFree()])
          .then((free) => free && this.claimFromLine())
          .then((leads) => {
            this.vacancy = null;
            if (leads) this.notify();
            else this.waitInLine();
          });
        this.vacancy = { end, settled };
      })
      // Released before its turn came.
      .catch(() => {});
  }

  /** Whether no tab came back for the outbox in the time a reload takes. */
  private async staysFree() {
    for (let check = 0; check < CHECKS; check++) {
      await new Promise((resolve) => setTimeout(resolve, RELOAD_MS / CHECKS));
      // Asking for the lock instead could keep the other tab from having it back.
      const { held = [] } = await navigator.locks.query().catch(() => ({ held: [] }));
      if (held.some(({ name }) => name === this.lockName)) return false;
    }
    return true;
  }

  private hold() {
    return new Promise<void>((resolve) => {
      this.release = resolve;
      if (this.stop.signal.aborted) resolve();
    });
  }

  private notify() {
    for (const listener of this.listeners) listener(this.leading);
  }

  releaseLeadership() {
    this.stop.abort();
    this.release?.();
    if (!this.leading) return;
    this.leading = false;
    this.notify();
  }

  isLeader() {
    return this.leading;
  }

  onLeadershipChange(listener: (isLeader: boolean) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/**
 * Has the outbox go on when the device cannot store how a try went, as when it is full. The library
 * would stop there and set no time for the next try, so this write, or those behind it, would wait
 * until something else has the outbox send. A page that opens then finds the write as it was stored
 * before, and sends that. Call it before the outbox is read, since nothing is sent before that.
 */
export function keepTrying(executor: OfflineExecutor) {
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const outbox = executor['outbox'];
  // biome-ignore lint/complexity/useLiteralKeys: private.
  const sender = executor['executor'];
  // The outbox can be read more than once.
  // biome-ignore lint/complexity/useLiteralKeys: private.
  if (!outbox || !sender || sender['outbox'] !== outbox) return;
  // biome-ignore lint/complexity/useLiteralKeys: private.
  sender['outbox'] = Object.assign(Object.create(outbox) as typeof outbox, {
    /** Notes that a try failed. The library has set the time for the next one by then. */
    update: async (id: string, changes: Partial<OfflineTransaction>) => {
      try {
        await outbox.update(id, changes);
      } catch (error) {
        const isGone = await outbox.get(id).then(
          (kept: OfflineTransaction | null) => !kept,
          () => false,
        );
        // Deleted as the account signed out in another tab, so it is not sent any more.
        if (isGone) throw error;
        console.warn('The device could not store that a change was not sent', error);
      }
    },
    /** Takes out a write that is done, which `pushWrites` has tried before. */
    remove: async (id: string) => {
      try {
        await outbox.remove(id);
      } catch (error) {
        console.warn('The device could not remove a change that is done', error);
        removeLater(id);
      }
    },
  });

  /** Left there, it would be sent again by the next page, over anything newer. */
  function removeLater(id: string, wait = 1000) {
    setTimeout(() => {
      // A sign-out has deleted it, or the next page has the outbox.
      if (!executor.isOfflineEnabled) return;
      outbox?.remove(id).catch(() => removeLater(id, Math.min(wait * 2, 60_000)));
    }, wait);
  }
}

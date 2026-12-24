import type { LeaderElection } from '@tanstack/offline-transactions';

/** How long a tab that kept the outbox has to come back to it, as it does after a reload. */
export const RELOAD_MS = 10_000;

/**
 * Lets one tab per user keep the outbox, by a Web Lock named after it. The library's own
 * election asks for the lock once, so when that tab closed its queued writes waited until some
 * other tab reloaded. Here every other tab stays in line for the lock, and the next one takes
 * the outbox over and sends what is left. It first gives a tab that only reloads the time to take
 * it back: offline, a tab without the outbox can neither send its queued changes nor save more.
 */
export class OutboxLeader implements LeaderElection {
  private leading = false;
  private readonly listeners = new Set<(isLeader: boolean) => void>();
  private readonly stop = new AbortController();
  private release: (() => void) | null = null;

  constructor(private readonly lockName: string) {}

  static isSupported() {
    return typeof navigator !== 'undefined' && 'locks' in navigator;
  }

  requestLeadership(): Promise<boolean> {
    return new Promise((resolve) => {
      navigator.locks
        .request(this.lockName, { ifAvailable: true }, (lock) => {
          if (!lock) {
            resolve(false);
            this.waitInLine();
            return;
          }
          this.leading = true;
          resolve(true);
          return this.hold();
        })
        .catch(() => resolve(false));
    });
  }

  private waitInLine() {
    const { signal } = this.stop;
    navigator.locks
      // Its turn comes when the tab with the outbox closes or reloads. Keeping the lock through
      // the wait would keep that tab from having it back.
      .request(this.lockName, { signal }, () => {})
      .then(() => new Promise<void>((resolve) => setTimeout(resolve, RELOAD_MS)))
      .then(() =>
        navigator.locks.request(this.lockName, { ifAvailable: true }, (lock) => {
          if (signal.aborted) return;
          if (!lock) {
            this.waitInLine();
            return;
          }
          this.leading = true;
          this.notify();
          return this.hold();
        }),
      )
      // Released before its turn came.
      .catch(() => {});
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

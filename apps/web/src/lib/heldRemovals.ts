import { useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { getServerUrl } from './serverUrl';
import { preferenceSnapshot, readPreference, watchPreferences, writePreference } from './storage';

/**
 * Files taken off a task or comment while Undo is still offered. The removal is held on the device
 * and only then made, because a removal cannot be taken back once it is queued: an upload's bytes
 * go at once, and the outbox may have sent it. Kept in local storage, it hides the file in every
 * tab, outlives a reload, and is made by whichever page is open once it is due.
 */

/** When each is due, by the file's id. */
const schema = z.record(z.string(), z.number());
type Held = z.infer<typeof schema>;
const none: Held = {};

const keyOf = (userId: string) => `throw-file-removals:${getServerUrl()}:${userId}`;
const read = (userId: string) => readPreference(keyOf(userId), schema, none);

/** For a page that closed while it offered Undo. An open one says when it is done offering. */
export const HOLD_MS = 30_000;
/** How long another tab leaves the removal to the one that offers Undo. */
const OTHER_TAB_MS = 5000;

export const heldRemovalIds = (userId: string) => Object.keys(read(userId));

export function forgetHeldRemovals(userId: string) {
  writePreference(keyOf(userId), none);
  localStorage.removeItem(keyOf(userId));
}

/** The ids of the files to hide. The same object until they change. */
export function useHeldRemovals(userId: string | null): Held {
  const raw = useSyncExternalStore(watchPreferences, () =>
    userId === null ? null : preferenceSnapshot(keyOf(userId)),
  );
  return useMemo(() => (raw === null || userId === null ? none : read(userId)), [raw, userId]);
}

type Context = {
  userId: string;
  /** Makes the removal. Resolves once the file is gone from what the device shows. */
  remove: (id: string) => Promise<void>;
  /** Whether the file is here, or null while the device cannot tell yet. */
  isHere: (id: string) => boolean | null;
  /** Whether no change may be made now: the account is signing out, or its changes are counted. */
  isHeld: () => boolean;
  /** A removal was made, or another tab took it back. Undo is over. */
  onSettled: (id: string) => void;
};

export class HeldRemovals {
  /** Those this page offers Undo for. */
  private readonly own = new Set<string>();
  private readonly running = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private lastSeen: string | null = null;

  constructor(private readonly context: Context) {}

  has(id: string) {
    return id in read(this.context.userId);
  }

  hold(id: string) {
    // It would go with the account, and nobody was asked about it.
    if (this.context.isHeld()) throw new Error('This account is signing out.');
    this.own.add(id);
    this.write({ ...read(this.context.userId), [id]: Date.now() + HOLD_MS });
  }

  /** Brings the file back. False when it is too late. */
  undo(id: string) {
    this.own.delete(id);
    if (!this.has(id) || this.running.has(id)) return false;
    this.drop(id);
    return true;
  }

  /**
   * Makes the removal now, if it is still held. Not while the account is signing out: if it stays
   * after all, the next `check` makes it.
   */
  async settle(id: string) {
    const { remove, isHere, isHeld, onSettled } = this.context;
    if (!this.has(id) || this.running.has(id) || isHeld()) return;
    const here = isHere(id);
    // Its row may only be on its way, as when the app has just started.
    if (here === null) return;
    this.running.add(id);
    try {
      if (here) await remove(id);
    } catch (error) {
      if (isHeld()) return;
      // It shows again, which says that it is still there.
      console.warn('A file could not be removed.', error);
    } finally {
      this.running.delete(id);
    }
    this.own.delete(id);
    this.drop(id);
    onSettled(id);
  }

  /** Makes those that are due, and waits for the next one. */
  check = () => {
    clearTimeout(this.timer);
    let next = Number.POSITIVE_INFINITY;
    const now = Date.now();
    for (const [id, until] of Object.entries(read(this.context.userId))) {
      const due = this.own.has(id) ? until : until + OTHER_TAB_MS;
      // A clock that was set back must not hold it for longer.
      if (due > now && until - now <= HOLD_MS) next = Math.min(next, due);
      else void this.settle(id);
    }
    if (next !== Number.POSITIVE_INFINITY) this.timer = setTimeout(this.check, next - now);
  };

  /** Follows what other tabs hold. Returns how to stop. */
  watch() {
    const stop = watchPreferences(() => {
      const seen = preferenceSnapshot(keyOf(this.context.userId));
      if (seen === this.lastSeen) return;
      this.lastSeen = seen;
      for (const id of this.own)
        if (!this.has(id)) {
          this.own.delete(id);
          this.context.onSettled(id);
        }
      this.check();
    });
    this.check();
    return () => {
      clearTimeout(this.timer);
      stop();
    };
  }

  private drop(id: string) {
    const { [id]: _, ...left } = read(this.context.userId);
    this.write(left);
  }

  private write(held: Held) {
    writePreference(keyOf(this.context.userId), held);
  }
}

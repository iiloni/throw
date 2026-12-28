import type { CompatibilityIssue } from '@throw/shared';
import { useSyncExternalStore } from 'react';

export type SyncStatus = {
  /** Writes made on this device that the server does not have yet. */
  pending: number;
  /** The device has no connection, or the server did not answer the last write or shape request. */
  offline: boolean;
  /** The server turned the saved token down, so writes wait for the user to sign in again. */
  signedOut: boolean;
  /** Sync waits for an app or server update; local data and queued writes stay intact. */
  incompatibility: CompatibilityIssue | null;
  /**
   * Another tab keeps this user's outbox, so writes from this one are not queued and need a
   * connection.
   */
  sharedTab: boolean;
  /**
   * The change that something in front of the server refuses, though the server never saw it. It
   * stays first in the queue and is tried again, and the ones after it wait.
   */
  blocked: BlockedChange | null;
};

export type BlockedChange = {
  /** Its write in the outbox. */
  id: string;
  /** What it is a change to, such as `Task “Bake bread”`. */
  label: string;
};

let status: SyncStatus = {
  pending: 0,
  offline: false,
  signedOut: false,
  sharedTab: false,
  incompatibility: null,
  blocked: null,
};
const listeners = new Set<() => void>();

export function getSyncStatus(): SyncStatus {
  return status;
}

export function updateSyncStatus(changes: Partial<SyncStatus>) {
  const next = { ...status, ...changes };
  if ((Object.keys(next) as (keyof SyncStatus)[]).every((key) => next[key] === status[key])) {
    return;
  }
  status = next;
  for (const listener of listeners) listener();
}

const pendingIds = new Set<string>();
// Remembered so a write that settles before it is counted is never counted.
const settledIds = new Set<string>();

// Writes another tab keeps and sends, counted here all the same.
const elsewhereIds = new Set<string>();

export function getPendingWriteIds() {
  return [...pendingIds];
}

/**
 * Counts the write with this transaction id as pending until `settlePendingWrite`. `elsewhere`
 * says that another tab sends it, until it is added again without. `again` says that it is to be sent,
 * though it may have settled here: another tab was done with it and closed before it could take it out.
 */
export function addPendingWrite(id: string, { elsewhere = false, again = false } = {}) {
  if (again) settledIds.delete(id);
  if (elsewhere) elsewhereIds.add(id);
  else elsewhereIds.delete(id);
  if (settledIds.has(id) || pendingIds.has(id)) return;
  pendingIds.add(id);
  updateSyncStatus({ pending: pendingIds.size });
}

export function settlePendingWrite(id: string) {
  settledIds.add(id);
  if (pendingIds.delete(id)) updateSyncStatus({ pending: pendingIds.size });
}

/** The writes this tab has to send itself, whether or not its outbox has stored them yet. */
export function getOwnPendingWriteIds() {
  return [...pendingIds].filter((id) => !elsewhereIds.has(id));
}

/** The writes counted here that another tab sends. */
export function getPendingWriteIdsElsewhere() {
  return [...pendingIds].filter((id) => elsewhereIds.has(id));
}

/** Whether this page saw the write with this transaction id reach the server, or fail for good. */
export function isSettledWrite(id: string) {
  return settledIds.has(id);
}

/** Whether this tab has a write to send, which says by itself whether the server answers. */
export function hasWriteToSend() {
  return getOwnPendingWriteIds().length > 0;
}

/** Whether the write with this transaction id is waiting for the server. */
export function isPendingWrite(id: string) {
  return pendingIds.has(id);
}

export function subscribeToSyncStatus(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(subscribeToSyncStatus, getSyncStatus);
}

/**
 * Whether a page should hold off showing its rows, or that it has none, while collections
 * load. Collections only finish loading once they reach the server, so a page stops waiting
 * as soon as the device's copy has something to show, or when there is no connection.
 */
export function useAwaitingSync(isLoading: boolean, shown: number) {
  const { offline, signedOut, incompatibility } = useSyncStatus();
  return isLoading && shown === 0 && !offline && !signedOut && !incompatibility;
}

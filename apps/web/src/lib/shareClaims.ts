import { currentPath, expiredUserId, getSignedInUser } from './auth';
import { addIncomingShare, claimIncomingShare, type IncomingShare } from './shareInbox';

/**
 * Whose a share is (ADR 0026). Kept apart from `incomingShares.ts`, which opens the account's
 * data: a share can arrive at the sign-in page.
 */

/**
 * Who a share that arrives now is for: the page's account, or the one whose session has just
 * ended, for whom it waits. Null while nobody uses the app, and then it is for whoever signs in.
 */
export function shareOwner() {
  const expired = expiredUserId();
  // The sign-in page asks for that account, though another one may still be signed in.
  if (expired && currentPath() === '/login') return expired;
  return getSignedInUser()?.id ?? expired;
}

const listeners = new Set<(id: string) => void>();

/** Hears of shares that arrive while the app is open. Returns the unsubscribe. */
export function onShareArrived(listener: (id: string) => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Keeps a share for its owner and has the app show it, unless it was dealt with before. */
export async function receiveShare(share: IncomingShare) {
  const { complete } = await addIncomingShare(share);
  if (!complete) for (const listener of listeners) listener(share.id);
}

/**
 * Takes the share that the service worker kept, and says what the page it opened has to do:
 * `mine` to go to the app, `unclaimed` to have someone sign in first.
 */
export async function claimWebShare(id: string): Promise<'mine' | 'unclaimed' | 'other' | 'gone'> {
  const owner = shareOwner();
  const share = owner ? await claimIncomingShare(id, owner) : null;
  if (!owner) return 'unclaimed';
  if (!share) return 'gone';
  return share.userId === owner ? 'mine' : 'other';
}

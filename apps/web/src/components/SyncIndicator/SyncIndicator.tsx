import type { CompatibilityIssue } from '@throw/shared';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { endExpiredSession } from '@/lib/auth';
import { useBackHandler } from '@/lib/backButton';
import type { Dependants } from '@/lib/collections';
import { DraftOpenError, prepareToLeavePage } from '@/lib/leavePage';
import { type BlockedChange, type SyncStatus, useSyncStatus } from '@/lib/syncStatus';

const PILL = 'flex w-fit items-center gap-1 rounded-full bg-secondary py-0.5 pr-0.5 pl-2.5';
const PILL_BUTTON =
  'min-h-11 rounded-full px-2 font-medium text-brand-link underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/60 disabled:opacity-60';

/** What keeps changes from the server, the most pressing first; null when nothing does. */
export type SyncNotice = {
  kind: 'signed-out' | CompatibilityIssue | 'offline' | 'blocked' | 'saving';
  /** The whole notice, such as `Offline · 3 unsaved`. */
  text: string;
};

export function syncNotice(status: SyncStatus): SyncNotice | null {
  const { pending, offline, signedOut, incompatibility, sharedTab, blocked } = status;
  const unsaved = pending > 0 ? ` · ${pending} unsaved` : '';
  if (signedOut) return { kind: 'signed-out', text: `Signed out${unsaved}` };
  if (incompatibility)
    return {
      kind: incompatibility,
      text: `${incompatibility === 'client-too-old' ? 'Update the app to sync' : 'Update the server to sync'}${unsaved}`,
    };
  if (offline)
    return {
      kind: 'offline',
      text: `${sharedTab ? 'Offline · use the other tab' : 'Offline'}${unsaved}`,
    };
  if (blocked) return { kind: 'blocked', text: `Blocked${unsaved}` };
  return pending > 0 ? { kind: 'saving', text: 'Saving…' } : null;
}

/** The way back from an ended session, and why it has to wait when it does. */
export function useSignInAgain() {
  const { signedOut } = useSyncStatus();
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A notice belongs to the expiry it was about, not to a later one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: resets whenever signedOut changes.
  useEffect(() => setError(null), [signedOut]);
  // A page restored from the back/forward cache comes back with the button still disabled.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setLeaving(false);
    };
    window.addEventListener('pageshow', restored);
    return () => window.removeEventListener('pageshow', restored);
  }, []);
  /** Whether the page is on its way to the sign-in page. */
  async function signInAgain() {
    setLeaving(true);
    setError(null);
    try {
      await prepareToLeavePage();
      endExpiredSession();
      return true;
    } catch (reason) {
      setLeaving(false);
      setError(
        reason instanceof DraftOpenError
          ? reason.message
          : 'Changes are still being saved on this device. Try again in a moment.',
      );
      return false;
    }
  }
  return { leaving, error, signInAgain };
}

/**
 * Says why changes are not reaching the server, and nothing when they are. For the headers of
 * boards and pages; the rail has a row of its own (`RailSyncNotice`).
 */
export function SyncIndicator() {
  const status = useSyncStatus();
  const { leaving, error, signInAgain } = useSignInAgain();
  const notice = syncNotice(status);
  if (!notice) return null;
  const text = <span role="status">{notice.text}</span>;
  if (notice.kind === 'blocked' && status.blocked)
    return (
      <div className={`${PILL} text-xs`}>
        {text}
        <BlockedDetails key={status.blocked.id} change={status.blocked} />
      </div>
    );
  if (notice.kind !== 'signed-out')
    return <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs">{text}</span>;
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      <div className={PILL}>
        {text}
        <button
          type="button"
          className={PILL_BUTTON}
          disabled={leaving}
          onClick={() => void signInAgain()}
        >
          Sign in again
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  );
}

function BlockedDetails({ change }: { change: BlockedChange }) {
  const [open, setOpen] = useState(false);
  useBackHandler(open, () => setOpen(false));
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger className={PILL_BUTTON}>Details</PopoverTrigger>
      <PopoverContent
        align="end"
        collisionPadding={12}
        aria-label="Blocked change"
        className={NOTICE_POPOVER}
      >
        <BlockedQuestion change={change} />
      </PopoverContent>
    </Popover>
  );
}

export const NOTICE_POPOVER = 'flex w-[min(20rem,calc(100vw-1.5rem))] flex-col gap-2 p-4 text-sm';

/**
 * Says what holds the queue up, and is the way out when it will not end by itself: the change stays
 * first in line, so nothing after it is sent until it gets through or is discarded.
 */
export function BlockedQuestion({ change }: { change: BlockedChange }) {
  const dependants = useDependants(change.id);
  const [confirming, setConfirming] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  async function discard() {
    setDiscarding(true);
    try {
      const { discardBlockedWrite } = await import('@/lib/collections');
      const outcome = await discardBlockedWrite(change.id);
      if (outcome === 'saved')
        toast('The change was saved', { description: 'It got through before it was discarded.' });
    } catch (error) {
      console.warn('A blocked change could not be discarded', error);
      toast.error('The change could not be discarded', { description: 'Try again in a moment.' });
    } finally {
      setDiscarding(false);
    }
  }
  return (
    <>
      <p className="font-semibold">Something is blocking a change</p>
      <p className="break-words">{change.label}</p>
      <p className="text-muted-foreground">
        {confirming
          ? discardQuestion(dependants)
          : 'A proxy or firewall between this device and your server refuses it. It is kept on this device and tried again, and the changes after it wait.'}
      </p>
      <div className="mt-1 flex justify-end gap-2">
        {confirming ? (
          <>
            <Button
              variant="ghost"
              className="min-h-11"
              disabled={discarding}
              onClick={() => setConfirming(false)}
            >
              Keep it
            </Button>
            <Button
              variant="destructive"
              className="min-h-11"
              disabled={discarding || !dependants}
              onClick={() => void discard()}
            >
              Discard
            </Button>
          </>
        ) : (
          <Button variant="outline" className="min-h-11" onClick={() => setConfirming(true)}>
            Discard change…
          </Button>
        )}
      </div>
    </>
  );
}

const count = (number: number, noun: string) => `${number} ${noun}${number === 1 ? '' : 's'}`;

/** Says what a discard takes along, before it is made. */
export function discardQuestion(dependants: Dependants | null) {
  const { changes = 0, trimmed = 0, files = 0, hasOthers = false } = dependants ?? {};
  const along = [
    ...(changes > 0 ? [count(changes, 'change')] : []),
    ...(files > 0 ? [count(files, 'file')] : []),
  ].join(' and ');
  const needs = changes + files === 1 ? 'needs' : 'need';
  return [
    along
      ? `Discard this change, and ${along} that ${needs} it? They are undone here and cannot be brought back.`
      : 'Discard this change? It is undone here and cannot be brought back.',
    ...(trimmed > 0
      ? [
          trimmed === 1
            ? '1 other change stays, without what it uses of this one.'
            : `${trimmed} other changes stay, without what they use of this one.`,
        ]
      : []),
    ...(hasOthers ? ['The other changes are then sent.'] : []),
  ].join(' ');
}

/** What goes with a change that is discarded now, or null until that is known. */
function useDependants(id: string) {
  const { pending } = useSyncStatus();
  const [dependants, setDependants] = useState<Dependants | null>(null);
  // Other changes can be made while the question is open.
  // biome-ignore lint/correctness/useExhaustiveDependencies: counts again as changes are made.
  useEffect(() => {
    let isCurrent = true;
    import('@/lib/collections')
      .then(({ dependantsOf }) => isCurrent && setDependants(dependantsOf(id)))
      .catch((error) => console.warn('Could not tell what a discard takes along', error));
    return () => {
      isCurrent = false;
    };
  }, [id, pending]);
  return dependants;
}

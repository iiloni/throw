import { CloudAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { endExpiredSession } from '@/lib/auth';
import { useBackHandler } from '@/lib/backButton';
import { DraftOpenError, prepareToLeavePage } from '@/lib/leavePage';
import { type BlockedChange, useSyncStatus } from '@/lib/syncStatus';

const PILL = 'flex w-fit items-center gap-1 rounded-full bg-secondary py-0.5 pr-0.5 pl-2.5';
const PILL_BUTTON =
  'min-h-11 rounded-full px-2 font-medium text-brand-link underline-offset-2 outline-none hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/60 disabled:opacity-60';

/**
 * Says why changes are not reaching the server, and nothing when they are. `compact` leaves only an
 * icon of a state that needs the user, for the shut rail, which has no room for words.
 */
export function SyncIndicator({ compact = false }: { compact?: boolean }) {
  const { pending, offline, signedOut, incompatibility, sharedTab, blocked } = useSyncStatus();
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
  async function signInAgain() {
    setLeaving(true);
    setError(null);
    try {
      await prepareToLeavePage();
      endExpiredSession();
    } catch (reason) {
      setLeaving(false);
      setError(
        reason instanceof DraftOpenError
          ? reason.message
          : 'Changes are still being saved on this device. Try again in a moment.',
      );
    }
  }
  const label = signedOut
    ? 'Signed out'
    : incompatibility === 'client-too-old'
      ? 'Update the app to sync'
      : incompatibility === 'server-too-old'
        ? 'Update the server to sync'
        : offline
          ? sharedTab
            ? 'Offline · use the other tab'
            : 'Offline'
          : blocked
            ? 'Blocked'
            : pending > 0
              ? 'Saving…'
              : null;
  if (!label) return null;
  const status = (
    <span role="status">
      {label}
      {pending > 0 && (signedOut || offline || incompatibility || blocked)
        ? ` · ${pending} unsaved`
        : ''}
    </span>
  );
  if (blocked && !signedOut && !incompatibility && !offline)
    return (
      <div className={compact ? undefined : `${PILL} text-xs`}>
        {compact ? <span className="sr-only">{status}</span> : status}
        <BlockedDetails key={blocked.id} change={blocked} compact={compact} />
      </div>
    );
  if (!signedOut)
    return <span className="rounded-full bg-secondary px-2.5 py-0.5 text-xs">{status}</span>;
  return (
    <div className="flex flex-col items-start gap-1 text-xs">
      <div className={PILL}>
        {status}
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

/**
 * Says what holds the queue up, and is the way out when it will not end by itself: the change stays
 * first in line, so nothing after it is sent until it gets through or is discarded.
 */
function BlockedDetails({ change, compact }: { change: BlockedChange; compact: boolean }) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  function toggle(next: boolean) {
    setOpen(next);
    setConfirming(false);
  }
  useBackHandler(open, () => toggle(false));
  async function discard() {
    setDiscarding(true);
    try {
      const { discardBlockedWrite } = await import('@/lib/collections');
      await discardBlockedWrite(change.id);
    } finally {
      setDiscarding(false);
    }
  }
  return (
    <Popover open={open} onOpenChange={toggle}>
      {compact ? (
        <PopoverTrigger
          aria-label="Blocked change"
          className="flex size-10 items-center justify-center rounded-full bg-secondary outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <CloudAlert aria-hidden className="size-5" />
        </PopoverTrigger>
      ) : (
        <PopoverTrigger className={PILL_BUTTON}>Details</PopoverTrigger>
      )}
      <PopoverContent
        align="end"
        collisionPadding={12}
        aria-label="Blocked change"
        className="flex w-[min(20rem,calc(100vw-1.5rem))] flex-col gap-2 p-4 text-sm"
      >
        <p className="font-semibold">Something is blocking a change</p>
        <p className="break-words">{change.label}</p>
        <p className="text-muted-foreground">
          {confirming
            ? 'Discard this change? It is undone here and cannot be brought back. The changes after it are then sent.'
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
                disabled={discarding}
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
      </PopoverContent>
    </Popover>
  );
}

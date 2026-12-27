import { LoaderCircle } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { catchUp } from '@/lib/catchUp';
import { curves } from '@/lib/motion';
import { useSyncStatus } from '@/lib/syncStatus';
import { cn } from '@/lib/utils';

/** Whether another state is shown instead: one that needs the user, or their own change. */
function useOtherState() {
  const { pending, offline, signedOut, incompatibility, blocked } = useSyncStatus();
  return pending > 0 || offline || signedOut || incompatibility !== null || blocked !== null;
}

/**
 * Says that newer changes may still arrive, after the app opens or comes back. It lies over the
 * page, so nothing moves as it comes and goes: `className` places it. `compact` leaves only the
 * icon, for the shut rail. Not a live region, unlike the other states: `SyncingAnnouncement` is.
 */
export function SyncingPill({
  compact = false,
  className,
}: {
  compact?: boolean;
  className?: string;
}) {
  const syncing = catchUp.useShown();
  if (useOtherState()) return null;
  return (
    <AnimatePresence initial={false}>
      {syncing && (
        <motion.span
          data-syncing=""
          title={compact ? 'Syncing…' : undefined}
          className={cn(
            'absolute flex w-max items-center gap-1.5 rounded-full bg-secondary text-xs',
            compact ? 'p-1.5' : 'pointer-events-none px-2.5 py-1',
            className,
          )}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1, transition: curves.enter }}
          exit={{ opacity: 0, transition: curves.fade }}
        >
          <LoaderCircle aria-hidden className="size-3.5 shrink-0 motion-safe:animate-spin" />
          <span className={compact ? 'sr-only' : undefined}>Syncing…</span>
        </motion.span>
      )}
    </AnimatePresence>
  );
}

let announced = false;

/** Tells a screen reader the first time only: a return to the app is not worth interrupting for. */
export function SyncingAnnouncement() {
  const shown = catchUp.useShown();
  const syncing = !useOtherState() && shown;
  const [speaking, setSpeaking] = useState(false);
  useEffect(() => {
    if (!syncing) setSpeaking(false);
    else if (!announced) {
      announced = true;
      setSpeaking(true);
    }
  }, [syncing]);
  return (
    <div aria-live="polite" className="sr-only">
      {speaking && 'Syncing. Newer changes may still arrive.'}
    </div>
  );
}

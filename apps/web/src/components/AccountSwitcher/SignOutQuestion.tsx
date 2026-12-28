import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { type SignOutLoss, unsyncedWarning } from './deviceAccounts';

/** Before a new question can be answered. The second click of a double click must not do it. */
const ASK_AGAIN_MS = 500;

/**
 * What signing out deletes, and the buttons to answer with. The same surface asks again when there
 * are more unsent changes once it was confirmed.
 */
export function SignOutQuestion({
  loss,
  leaving,
  onCancel,
  onSignOut,
}: {
  loss: SignOutLoss;
  leaving: boolean;
  onCancel: () => void;
  onSignOut: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const [answerable, setAnswerable] = useState<SignOutLoss | null>(null);
  useEffect(() => {
    if (!loss.again || leaving) return;
    // The button that was pressed could not keep the focus while it was off.
    cancel.current?.focus();
    const timer = setTimeout(() => setAnswerable(loss), ASK_AGAIN_MS);
    return () => clearTimeout(timer);
  }, [loss, leaving]);
  return (
    <>
      <p aria-live="polite" className="mb-5 text-muted-foreground text-sm">
        {loss.again && loss.pending !== null && 'There are new changes. '}
        {unsyncedWarning(loss.pending) ??
          'This removes its tasks from this device. Sign in again to sync them from the server.'}
      </p>
      <div className="flex justify-end gap-2 pb-1">
        <Button ref={cancel} variant="ghost" disabled={leaving} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          disabled={leaving || (loss.again === true && answerable !== loss)}
          onClick={onSignOut}
        >
          Sign out
        </Button>
      </div>
    </>
  );
}

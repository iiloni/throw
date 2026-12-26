import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { waitingShares } from '@/lib/incomingShares';
import type { ShareDraft } from '@/lib/shareDraft';

/** Lets the capture window finish leaving, or the next share would open in what is left of it. */
const NEXT_SHARE_MS = 500;

/**
 * Opens the capture window for each share that waits (ADR 0026), one after the other. `ready` is
 * whether it could open now, and `isBusy` whether it would take the place of something unsaved.
 */
export function useShareCapture({
  ready,
  hasProjects,
  isBusy,
  open,
}: {
  ready: boolean;
  hasProjects: boolean;
  isBusy: boolean;
  open: (share: ShareDraft) => void;
}) {
  const share = waitingShares.use()[0];
  const opened = useRef('');
  const [told, setTold] = useState(false);
  const openShare = useRef(open);
  openShare.current = open;

  useEffect(() => {
    if (!share || !ready || !hasProjects || isBusy) return;
    const timer = setTimeout(
      () => {
        opened.current = share.id;
        openShare.current(share);
      },
      opened.current ? NEXT_SHARE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [share, ready, hasProjects, isBusy]);

  // A task needs a project, and nothing else would say why nothing opens.
  const isStuck = !!share && ready && !hasProjects;
  useEffect(() => {
    if (!isStuck || told) return;
    setTold(true);
    toast('Create a project to add what you shared.');
  }, [isStuck, told]);
}

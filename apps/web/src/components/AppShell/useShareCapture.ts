import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { openedFile } from '@/components/MediaViewer/viewer';
import { waitingShares } from '@/lib/incomingShares';
import type { ShareDraft } from '@/lib/shareDraft';

/** Lets a window that closes leave first. A second tap meant for that one would cancel the share. */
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
  const wasBusy = useRef(false);
  const [told, setTold] = useState(false);
  const openShare = useRef(open);
  openShare.current = open;

  useEffect(() => {
    if (isBusy) wasBusy.current = true;
    if (!share || !ready || !hasProjects || isBusy) return;
    // A photo or video on the whole screen would cover the window, and leaves first too.
    if (openedFile.get()) {
      openedFile.set(null);
      wasBusy.current = true;
    }
    const timer = setTimeout(
      () => {
        wasBusy.current = false;
        openShare.current(share);
      },
      wasBusy.current ? NEXT_SHARE_MS : 0,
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

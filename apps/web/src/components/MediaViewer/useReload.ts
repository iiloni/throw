import { useRef, useState } from 'react';
import type { AttachmentSource } from '@/lib/attachments';

/** One new link in this time. A file that fails again so soon is at fault itself. */
const RETRY_MS = 60_000;

/**
 * What to do when an element cannot load a file: its link may have expired, so it gets a new one,
 * and has failed only when that does not load either.
 */
export function useReload({ url, retry }: AttachmentSource) {
  const [broken, setBroken] = useState<string | null>(null);
  const last = useRef(Number.NEGATIVE_INFINITY);
  const reload = () => {
    last.current = performance.now();
    setBroken(null);
    retry();
  };
  return {
    hasFailed: url !== null && broken === url,
    onError: () => {
      const isOwnCopy = url?.startsWith('blob:');
      if (isOwnCopy || performance.now() - last.current < RETRY_MS) setBroken(url);
      else reload();
    },
    reload,
  };
}

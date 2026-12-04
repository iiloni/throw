import { api } from './api';
import { getAuthToken } from './auth';
import { getSyncStatus } from './syncStatus';

/** Well inside the shortest quiet window Settings offers (30 s). */
export const TYPING_HEARTBEAT_MS = 10_000;

/**
 * A description is a draft until its pane closes, so a webhook's quiet window (ADR 0015) could
 * run out while it is still being written. Each edit calls `typed`, which tells the server at
 * most once per interval, on the edit itself: a pause sends nothing, and there is no timer to
 * outlive the editor. It is a hint, so it is never queued or retried, and an offline device,
 * an older server (404) or a failed request stays silent. It does not ask whether the device is
 * online: the sync status's `offline` outlasts a transient server error, and the WebView's
 * `navigator.onLine` is not trusted on Android, while a request made offline fails at once.
 */
export function createTypingHeartbeat(
  taskId: string,
  {
    send = api.taskTyping,
    interval = TYPING_HEARTBEAT_MS,
    now = Date.now,
  }: {
    send?: (taskId: string) => Promise<unknown>;
    interval?: number;
    now?: () => number;
  } = {},
) {
  let last = Number.NEGATIVE_INFINITY;
  return {
    typed() {
      const at = now();
      if (at - last < interval) return;
      const status = getSyncStatus();
      if (status.signedOut || status.incompatibility || !getAuthToken()) return;
      last = at;
      try {
        void send(taskId).catch(() => {});
      } catch {
        // A hint only.
      }
    },
  };
}

import type { WebhookQuietMode } from '@throw/shared';
import { useCallback, useEffect } from 'react';
import { toast } from 'sonner';
import { ApiError, api } from './api';
import { createStore } from './store';
import { useSyncStatus } from './syncStatus';

/**
 * Quiet mode for the signed-in user's webhooks in a workspace (ADR 0015): nothing is sent
 * while it is on, and turning it off sends the net effect at once. The state is the server's;
 * this keeps the last answer per workspace, asks again when the page comes back into view, and
 * tells the other tabs when one of them toggles it or changes a webhook.
 */
type Entry =
  | { status: 'unavailable' }
  | { status: 'ready'; mode: WebhookQuietMode; saving: boolean };

const entries = createStore<ReadonlyMap<string, Entry>>(new Map());
const loading = new Map<string, Promise<void>>();
const channel =
  typeof BroadcastChannel === 'function' ? new BroadcastChannel('throw-webhook-quiet-mode') : null;

function put(workspaceId: string, entry: Entry) {
  const next = new Map(entries.get());
  next.set(workspaceId, entry);
  entries.set(next);
}

function load(workspaceId: string) {
  const running = loading.get(workspaceId);
  if (running) return running;
  const request = api
    .webhookQuietMode(workspaceId, AbortSignal.timeout(10_000))
    .then(
      (mode) => {
        const current = entries.get().get(workspaceId);
        // A toggle on its way answers for itself.
        if (current?.status === 'ready' && current.saving) return;
        put(workspaceId, { status: 'ready', mode, saving: false });
      },
      (error: unknown) => {
        // An older server has no quiet mode. Otherwise the last answer stands until the next.
        if (error instanceof ApiError && error.status === 404)
          put(workspaceId, { status: 'unavailable' });
      },
    )
    .finally(() => loading.delete(workspaceId));
  loading.set(workspaceId, request);
  return request;
}

/** Asks the server again, here and in the other tabs: after a webhook is added, changed or removed. */
export function refreshWebhookQuietMode(workspaceId?: string) {
  const ids = workspaceId ? [workspaceId] : [...entries.get().keys()];
  for (const id of ids) void load(id);
  channel?.postMessage(workspaceId ?? null);
}

channel?.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
  const ids = typeof data === 'string' ? [data] : [...entries.get().keys()];
  for (const id of ids) if (entries.get().has(id)) void load(id);
});

async function toggle(workspaceId: string) {
  const current = entries.get().get(workspaceId);
  if (current?.status !== 'ready' || current.saving) return;
  const quiet = !current.mode.quiet;
  put(workspaceId, {
    status: 'ready',
    mode: { ...current.mode, quiet, since: quiet ? new Date().toISOString() : null },
    saving: true,
  });
  try {
    const mode = await api.setWebhookQuietMode({ workspaceId, quiet });
    put(workspaceId, { status: 'ready', mode, saving: false });
    channel?.postMessage(workspaceId);
  } catch {
    put(workspaceId, { status: 'ready', mode: current.mode, saving: false });
    toast.error(
      quiet
        ? 'Quiet mode could not be turned on. Webhooks still send.'
        : 'Quiet mode could not be turned off. Webhooks stay paused.',
    );
  }
}

/**
 * The workspace's quiet mode, or null when the toggle has nothing to offer: no workspace, an
 * older server, no answer yet, offline, or no webhook turned on and quiet mode already off.
 */
export function useWebhookQuietMode(workspaceId: string | undefined) {
  const all = entries.use();
  const { offline, signedOut } = useSyncStatus();

  useEffect(() => {
    if (!workspaceId) return;
    void load(workspaceId);
    const again = () => {
      if (document.visibilityState === 'visible') void load(workspaceId);
    };
    window.addEventListener('focus', again);
    document.addEventListener('visibilitychange', again);
    return () => {
      window.removeEventListener('focus', again);
      document.removeEventListener('visibilitychange', again);
    };
  }, [workspaceId]);
  // Coming back online asks again, since quiet mode may have changed elsewhere meanwhile.
  useEffect(() => {
    if (workspaceId && !offline) void load(workspaceId);
  }, [workspaceId, offline]);

  const onToggle = useCallback(() => {
    if (workspaceId) void toggle(workspaceId);
  }, [workspaceId]);

  const entry = workspaceId ? all.get(workspaceId) : undefined;
  if (!entry || entry.status !== 'ready' || offline || signedOut) return null;
  // Quiet mode left on stays offered after its last webhook is turned off, so it can end.
  if (!entry.mode.quiet && entry.mode.enabledWebhooks === 0) return null;
  return { quiet: entry.mode.quiet, saving: entry.saving, toggle: onToggle };
}

/** What the toggle says it does, beside its label. */
export const quietModeHint = (quiet: boolean) =>
  quiet
    ? 'Quiet mode on: webhooks are paused. Turn it off to send what changed.'
    : 'Quiet mode off: pause webhooks while you make changes.';

/** Read with the phone's title while its mark shows. */
export const QUIET_MODE_DESCRIPTION = 'Quiet mode is on: webhooks are paused.';

/** For tests: forget every workspace's answer. */
export function resetWebhookQuietMode() {
  entries.set(new Map());
  loading.clear();
}

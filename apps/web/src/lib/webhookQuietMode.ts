import type { WebhookQueued, WebhookQuietMode } from '@throw/shared';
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
/** Workspaces asked about again while a read was on its way, whose answer may predate the ask. */
const askAgain = new Set<string>();
/** Bumped by every toggle, so a read sent before one never replaces what it set. */
const generations = new Map<string, number>();
const channel =
  typeof BroadcastChannel === 'function' ? new BroadcastChannel('throw-webhook-quiet-mode') : null;

function put(workspaceId: string, entry: Entry) {
  const next = new Map(entries.get());
  next.set(workspaceId, entry);
  entries.set(next);
}

function load(workspaceId: string): Promise<void> {
  const running = loading.get(workspaceId);
  if (running) {
    askAgain.add(workspaceId);
    return running;
  }
  const generation = generations.get(workspaceId) ?? 0;
  const request = api
    .webhookQuietMode(workspaceId, AbortSignal.timeout(10_000))
    .then(
      (mode) => {
        const current = entries.get().get(workspaceId);
        // A toggle since this read was sent answers for itself.
        if ((generations.get(workspaceId) ?? 0) !== generation) return;
        if (current?.status === 'ready' && current.saving) return;
        put(workspaceId, { status: 'ready', mode, saving: false });
      },
      (error: unknown) => {
        // An older server has no quiet mode. Otherwise the last answer stands until the next.
        if (error instanceof ApiError && error.status === 404)
          put(workspaceId, { status: 'unavailable' });
      },
    )
    .finally(() => {
      loading.delete(workspaceId);
      if (askAgain.delete(workspaceId)) void load(workspaceId);
    });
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
  generations.set(workspaceId, (generations.get(workspaceId) ?? 0) + 1);
  put(workspaceId, {
    status: 'ready',
    mode: { ...current.mode, quiet, since: quiet ? new Date().toISOString() : null },
    saving: true,
  });
  try {
    const mode = await api.setWebhookQuietMode({ workspaceId, quiet });
    // A read sent while this was saving may have been answered before the write landed: drop
    // it, and ask again after it so whatever else it was asked for still arrives.
    generations.set(workspaceId, (generations.get(workspaceId) ?? 0) + 1);
    if (loading.has(workspaceId)) askAgain.add(workspaceId);
    put(workspaceId, { status: 'ready', mode, saving: false });
    // Ending it sent what waited; starting it again begins a new queue.
    forgetQueue(workspaceId);
    channel?.postMessage(workspaceId);
  } catch {
    put(workspaceId, { status: 'ready', mode: current.mode, saving: false });
    toast.error(
      quiet
        ? 'Quiet mode could not be turned on. Webhooks still send.'
        : 'Quiet mode could not be turned off. Webhooks stay paused.',
    );
    // The request may have reached the server before it failed: show what the server has.
    void load(workspaceId);
  }
}

/**
 * The workspace's quiet mode, or null when there is nothing to show: no workspace, an older
 * server, no answer yet, or quiet mode off with no webhook turned on or no connection. Quiet
 * mode left on stays shown, as a reminder, even offline; `usable` says whether it can be
 * turned off now.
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

  const usable = !offline && !signedOut;
  const onToggle = useCallback(() => {
    if (workspaceId && usable) void toggle(workspaceId);
  }, [workspaceId, usable]);

  const entry = workspaceId ? all.get(workspaceId) : undefined;
  if (!entry || entry.status !== 'ready') return null;
  // Quiet mode left on stays offered after its last webhook is turned off, so it can end.
  if (!entry.mode.quiet && (!usable || entry.mode.enabledWebhooks === 0)) return null;
  return {
    quiet: entry.mode.quiet,
    since: entry.mode.since,
    saving: entry.saving,
    usable,
    toggle: onToggle,
  };
}

/**
 * Whether the workspace has a quiet mode toggle while there is a connection, or null until the
 * server has said. Unlike the toggle itself it does not come and go with the connection, for a
 * layout that leaves room for it. Reads what `useWebhookQuietMode` asks for.
 */
export function useHasQuietMode(workspaceId: string | undefined) {
  const entry = entries.use().get(workspaceId ?? '');
  if (!entry) return null;
  return entry.status === 'ready' && (entry.mode.quiet || entry.mode.enabledWebhooks > 0);
}

/** What the toggle says it does, beside its label. */
export const quietModeHint = (quiet: boolean, usable = true) =>
  !usable
    ? 'Quiet mode on: webhooks are paused. Reconnect to turn it off.'
    : quiet
      ? 'Quiet mode on: webhooks are paused. Turn it off to send what changed.'
      : 'Quiet mode off: pause webhooks while you make changes.';

/** Read with the phone's title while its mark shows. */
export const QUIET_MODE_DESCRIPTION = 'Quiet mode is on: webhooks are paused.';

/**
 * What quiet mode holds (THR-253): the user's waiting deliveries, read from the server each
 * time the preview opens while online, so it is never older than the look that asked for it.
 * The last answer stays shown while the next is on its way, and offline, as what was last seen.
 */
export type QuietModeQueue = {
  queued: WebhookQueued | null;
  loading: boolean;
  /** The last read failed; `queued`, if any, is from before. */
  failed: boolean;
  /** An older server has no preview. */
  unsupported: boolean;
};

const EMPTY_QUEUE: QuietModeQueue = {
  queued: null,
  loading: false,
  failed: false,
  unsupported: false,
};
const queues = createStore<ReadonlyMap<string, QuietModeQueue>>(new Map());
/** Bumped by every read, so only the latest one answers. */
const queueReads = new Map<string, number>();

function putQueue(workspaceId: string, change: Partial<QuietModeQueue>) {
  const next = new Map(queues.get());
  next.set(workspaceId, { ...(next.get(workspaceId) ?? EMPTY_QUEUE), ...change });
  queues.set(next);
}

function forgetQueue(workspaceId: string) {
  if (!queues.get().has(workspaceId)) return;
  queueReads.set(workspaceId, (queueReads.get(workspaceId) ?? 0) + 1);
  const next = new Map(queues.get());
  next.delete(workspaceId);
  queues.set(next);
}

export async function loadQuietModeQueue(workspaceId: string) {
  const read = (queueReads.get(workspaceId) ?? 0) + 1;
  queueReads.set(workspaceId, read);
  putQueue(workspaceId, { loading: true });
  const latest = () => queueReads.get(workspaceId) === read;
  try {
    const queued = await api.webhookQueued(workspaceId, AbortSignal.timeout(10_000));
    // A server upgraded since an earlier 404 answers now.
    if (latest())
      putQueue(workspaceId, { queued, loading: false, failed: false, unsupported: false });
  } catch (error) {
    if (!latest()) return;
    if (error instanceof ApiError && error.status === 404)
      putQueue(workspaceId, { queued: null, loading: false, unsupported: true });
    else putQueue(workspaceId, { loading: false, failed: true });
  }
}

/**
 * The preview of what quiet mode holds, read again whenever `open` turns true while online
 * (and on reconnecting while open). `offline` says the answer, if any, is what was last seen.
 */
export function useQuietModeQueue(workspaceId: string | undefined, open: boolean) {
  const all = queues.use();
  const { offline, signedOut } = useSyncStatus();
  const online = !offline && !signedOut;
  useEffect(() => {
    if (workspaceId && open && online) void loadQuietModeQueue(workspaceId);
  }, [workspaceId, open, online]);
  const queue = (workspaceId && all.get(workspaceId)) || EMPTY_QUEUE;
  return { ...queue, offline: !online };
}

/** For tests: forget every workspace's answer. */
export function resetWebhookQuietMode() {
  entries.set(new Map());
  loading.clear();
  askAgain.clear();
  generations.clear();
  queues.set(new Map());
  queueReads.clear();
}

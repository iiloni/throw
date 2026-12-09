import type { Webhook, WebhooksResponse } from '@throw/shared';
import { createContext, useCallback, useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { ApiError, api } from './api';
import { refreshWebhookQuietMode } from './webhookQuietMode';

type State =
  | { status: 'loading' | 'unavailable' | 'error' }
  | { status: 'ready'; inventory: WebhooksResponse };

/** The account's webhooks. An older server without the API answers 404 and hides the page. */
export function useWebhookSettings() {
  const [state, setState] = useState<State>({ status: 'loading' });
  // Counts this page's own edits, so a refresh that left before one does not undo it.
  const edits = useRef(0);

  useEffect(() => {
    if (state.status !== 'loading') return;
    const abort = new AbortController();
    const signal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)])
        : abort.signal;
    void api.webhooks(signal).then(
      (inventory) => {
        if (!abort.signal.aborted) setState({ status: 'ready', inventory });
      },
      (error: unknown) => {
        if (abort.signal.aborted) return;
        setState({
          status: error instanceof ApiError && error.status === 404 ? 'unavailable' : 'error',
        });
      },
    );
    return () => abort.abort();
  }, [state.status]);

  const change = (update: (webhooks: Webhook[]) => Webhook[]) => {
    // The rail offers quiet mode only while a webhook is on.
    refreshWebhookQuietMode();
    edits.current++;
    setState((current) =>
      current.status === 'ready'
        ? {
            ...current,
            inventory: { ...current.inventory, webhooks: update(current.inventory.webhooks) },
          }
        : current,
    );
  };

  /**
   * Reads the list again behind what is shown. The hub loads it once for all of Settings, while
   * agents, projects and workspaces change on other pages, such as an agent made with a token
   * that a webhook can now follow. Answers a cleanup that drops a refresh still on its way.
   */
  const refresh = useCallback(() => {
    const abort = new AbortController();
    const since = edits.current;
    void api.webhooks(abort.signal).then(
      (inventory) => {
        if (abort.signal.aborted || edits.current !== since) return;
        setState((current) =>
          current.status === 'ready' ? { status: 'ready', inventory } : current,
        );
      },
      // What is shown stays; the next visit asks again.
      () => {},
    );
    return () => abort.abort();
  }, []);

  return {
    state,
    retry: () => setState({ status: 'loading' }),
    refresh,
    added: (webhook: Webhook) => change((webhooks) => [...webhooks, webhook]),
    replaced: (webhook: Webhook) =>
      change((webhooks) => webhooks.map((item) => (item.id === webhook.id ? webhook : item))),
    removed: (id: string) => change((webhooks) => webhooks.filter((item) => item.id !== id)),
  };
}

export const WebhookSettingsContext = createContext<ReturnType<typeof useWebhookSettings> | null>(
  null,
);

// A route's own refusal names its reason. A request validator's 400 has a structured error.
const refusalSchema = z.object({ error: z.string() });

/** The reason in an API error's JSON body, or null when something else answered. */
export const errorBody = (message: string) => {
  try {
    const parsed = refusalSchema.safeParse(JSON.parse(message));
    return parsed.success ? parsed.data.error : null;
  } catch {
    return null;
  }
};

/** The server's reason for refusing a webhook, such as a URL it will not deliver to. */
export function webhookErrorMessage(error: unknown, fallback: string) {
  if (error instanceof ApiError && error.status === 400)
    return errorBody(error.message) ?? fallback;
  return fallback;
}

import type { AgentGrant, McpToken, McpTokensResponse } from '@throw/shared';
import { createContext, useEffect, useRef, useState } from 'react';
import { ApiError, api } from './api';
import { refreshMentionables } from './mentionables';

type State =
  | { status: 'loading' | 'unavailable' | 'error' }
  | { status: 'ready'; inventory: McpTokensResponse };

/** The agent a token or app acts as (THR-201), where the server names agents apart. */
export function agentOf(inventory: McpTokensResponse, tokenId: string) {
  return inventory.agents?.find(({ tokenIds }) => tokenIds.includes(tokenId)) ?? null;
}

/** Which agents a token or app acts as (THR-237); null from a server without shared tokens. */
export function grantOf(grants: readonly AgentGrant[], tokenId: string) {
  return grants.find((grant) => grant.tokenId === tokenId) ?? null;
}

/** The grants with `grant` in place of the token's own. */
export const withGrant = (grants: readonly AgentGrant[], grant: AgentGrant) => [
  ...grants.filter(({ tokenId }) => tokenId !== grant.tokenId),
  grant,
];

/**
 * Asks again who a workspace's comments can @mention: which agents some token or app can act
 * as decides which the picker offers (THR-250).
 */
export const refreshConnected = (workspaceId: string) =>
  void refreshMentionables(workspaceId, true);

export function useMcpSettings() {
  const [state, setState] = useState<State>({ status: 'loading' });
  // Counts the changes made here, so a refresh sent before one never undoes it.
  const changes = useRef(0);

  useEffect(() => {
    if (state.status !== 'loading') return;
    const abort = new AbortController();
    const signal =
      typeof AbortSignal.any === 'function'
        ? AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)])
        : abort.signal;
    void api.mcpTokens(signal).then(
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

  const tokenOf = (id: string) =>
    state.status === 'ready' ? state.inventory.tokens.find((token) => token.id === id) : undefined;

  function retry() {
    setState({ status: 'loading' });
  }

  /** Reads the list again after agents change elsewhere in Settings (THR-201). */
  function refresh() {
    const since = changes.current;
    void api.mcpTokens().then(
      (inventory) => {
        if (changes.current !== since) return;
        setState((latest) => (latest.status === 'ready' ? { ...latest, inventory } : latest));
      },
      () => undefined,
    );
  }

  // A new token can start an agent, so the server answers with the agents as they now are.
  function added(token: McpToken, agents?: McpTokensResponse['agents'], grant?: AgentGrant) {
    changes.current += 1;
    setState((current) =>
      current.status === 'ready'
        ? {
            ...current,
            inventory: {
              ...current.inventory,
              tokens: [...current.inventory.tokens, token],
              agents: agents ?? current.inventory.agents,
              agentGrants: grant
                ? withGrant(current.inventory.agentGrants, grant)
                : current.inventory.agentGrants,
            },
          }
        : current,
    );
    refreshConnected(token.workspaceId);
  }

  /**
   * A token or app now acts as other agents (THR-237). The grant shows at once; the agents'
   * own lists of what acts as them (and any agent the change started) follow from the server.
   */
  function regranted(grant: AgentGrant) {
    changes.current += 1;
    const token = tokenOf(grant.tokenId);
    if (token) refreshConnected(token.workspaceId);
    setState((current) =>
      current.status === 'ready'
        ? {
            ...current,
            inventory: {
              ...current.inventory,
              agentGrants: withGrant(current.inventory.agentGrants, grant),
            },
          }
        : current,
    );
    refresh();
  }

  function renamed(token: McpToken) {
    changes.current += 1;
    setState((current) =>
      current.status === 'ready'
        ? {
            ...current,
            inventory: {
              ...current.inventory,
              tokens: current.inventory.tokens.map((item) => (item.id === token.id ? token : item)),
            },
          }
        : current,
    );
  }

  function removed(id: string) {
    changes.current += 1;
    const token = tokenOf(id);
    if (token) refreshConnected(token.workspaceId);
    setState((current) =>
      current.status === 'ready'
        ? {
            ...current,
            inventory: {
              ...current.inventory,
              tokens: current.inventory.tokens.filter((token) => token.id !== id),
            },
          }
        : current,
    );
  }

  return { state, retry, refresh, added, regranted, renamed, removed };
}

export const McpSettingsContext = createContext<ReturnType<typeof useMcpSettings> | null>(null);

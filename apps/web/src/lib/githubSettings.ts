import type { GithubBackfillResult, GithubConnection, GithubStatusRules } from '@throw/shared';
import { createContext, useCallback, useEffect, useMemo } from 'react';
import { ApiError, api } from './api';
import { createStore } from './store';
import { errorBody } from './webhookSettings';

type State =
  | { status: 'loading' | 'unavailable' | 'error' }
  | {
      status: 'ready';
      connection: GithubConnection | null;
      setup?: { secret: string; rotated: boolean };
    };

/** A history sync of one connection, from its start until project settings closes. */
export type GithubBackfill = Pick<GithubConnection, 'createdAt' | 'repository'> &
  (
    | { status: 'running' }
    | { status: 'done'; result: GithubBackfillResult }
    | { status: 'failed'; message: string }
  );

/** Project settings keeps the one-time setup in memory until dismissed or the project changes. */
export function useGithubConnection(projectId: string | undefined) {
  const project = useMemo(
    () => ({
      state: createStore<State>({ status: projectId ? 'loading' : 'unavailable' }),
      backfill: createStore<GithubBackfill | null>(null),
      revision: 0,
    }),
    [projectId],
  );
  const state = project.state.use();
  const backfill = project.backfill.use();
  const load = useCallback(
    async (signal: AbortSignal, quiet: boolean) => {
      if (!projectId) return;
      const revision = ++project.revision;
      const timed =
        typeof AbortSignal.any === 'function'
          ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
          : signal;
      try {
        const { connection } = await api.githubConnection(projectId, timed);
        if (signal.aborted || revision !== project.revision) return;
        const current = project.state.get();
        const setup =
          current.status === 'ready' &&
          connection &&
          connection.createdAt === current.connection?.createdAt
            ? current.setup
            : undefined;
        project.state.set({ status: 'ready', connection, setup });
      } catch (error) {
        if (signal.aborted || revision !== project.revision || quiet) return;
        project.state.set({
          status: error instanceof ApiError && error.status === 404 ? 'unavailable' : 'error',
        });
      }
    },
    [project, projectId],
  );

  useEffect(() => {
    if (state.status !== 'loading') return;
    const abort = new AbortController();
    void load(abort.signal, false);
    return () => abort.abort();
  }, [state.status, load]);

  const refresh = useCallback(() => {
    void load(new AbortController().signal, true);
  }, [load]);
  const set = (
    connection: GithubConnection | null,
    setup?: { secret: string; rotated: boolean },
  ) => {
    project.revision++;
    project.state.set({ status: 'ready', connection, setup });
  };
  /** Kept here so that a sync goes on, and can be read, while another page is open. */
  const startBackfill = async ({ projectId, createdAt, repository }: GithubConnection) => {
    const run: GithubBackfill = { createdAt, repository, status: 'running' };
    project.backfill.set(run);
    let outcome: GithubBackfill;
    try {
      outcome = { ...run, status: 'done', result: await backfillGithubHistory(projectId) };
    } catch (error) {
      outcome = { ...run, status: 'failed', message: backfillErrorMessage(error) };
      // It may have been refused because the connection is no longer what this page shows.
      refresh();
    }
    // Another connection's sync may have been started meanwhile.
    if (project.backfill.get() === run) project.backfill.set(outcome);
    return outcome.status === 'done';
  };
  return {
    state,
    backfill,
    startBackfill,
    showSecret: (result: { connection: GithubConnection; secret: string }, rotated: boolean) =>
      set(result.connection, { secret: result.secret, rotated }),
    dismissSecret: () => {
      const current = project.state.get();
      if (current.status === 'ready') set(current.connection);
    },
    retry: () => project.state.set({ status: 'loading' }),
    refresh,
    changed: set,
    removed: () => set(null),
  };
}

/**
 * A connection's status rules, or null when its server is older than them and cannot store
 * any, so the rules are not offered.
 */
export const githubStatusRules = (connection: GithubConnection | null) =>
  connection?.statusRules ?? null;

/**
 * Saves the rules named (ADR 0017); null turns one off and a rule left out keeps its status.
 * Rejects with the server's 400 when a status is not the project's. Hand the connection it
 * returns to `changed`.
 */
export async function saveGithubStatusRules(projectId: string, rules: Partial<GithubStatusRules>) {
  const { connection } = await api.updateGithubConnection(projectId, { statusRules: rules });
  return connection;
}

/**
 * Reads the project's past pull requests and releases from GitHub (ADR 0017). Offer it by the
 * connection's `canBackfill`. Rejects with the server's reason; see `backfillErrorMessage`.
 */
export const backfillGithubHistory = (projectId: string) => api.backfillGithub(projectId);

function waitOf(seconds: number) {
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  if (minutes === 1) return 'a minute';
  if (minutes < 60) return `${minutes} minutes`;
  const hours = Math.ceil(minutes / 60);
  return hours === 1 ? 'an hour' : `${hours} hours`;
}

/** Why a history sync failed, in the server's words where it gave any. */
export function backfillErrorMessage(error: unknown) {
  if (error instanceof ApiError) {
    const reason = errorBody(error.message);
    if (error.status === 429) {
      const limited = (reason ?? 'GitHub is limiting requests.').replace(/ Try again later\.$/, '');
      return `${limited} Try again ${error.retryAfter ? `in about ${waitOf(error.retryAfter)}` : 'later'}.`;
    }
    if (reason) return reason;
    if (error.status === 404) return 'This server cannot sync GitHub history.';
    return 'The sync did not finish. Try again in a few minutes.';
  }
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return 'The sync is taking longer than expected and may still finish on the server. Try again in a few minutes.';
  return 'Could not sync GitHub history. Check your connection and try again.';
}

export const GithubConnectionContext = createContext<ReturnType<typeof useGithubConnection> | null>(
  null,
);

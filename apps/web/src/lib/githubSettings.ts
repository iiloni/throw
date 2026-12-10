import type {
  CreateGithubRepositoryConnection,
  GithubBackfillResult,
  GithubConnection,
  GithubConnectionResponse,
  GithubRepositoryConnection,
  GithubStatusRules,
  UpdateGithubRepositoryConnection,
} from '@throw/shared';
import { createContext, useCallback, useEffect, useMemo } from 'react';
import { ApiError, api } from './api';
import { CompatibilityError } from './compatibility';
import { createStore } from './store';
import { errorBody } from './webhookSettings';

/**
 * GitHub's settings (ADR 0017): the workspace's repositories (Settings → GitHub) and the ones a
 * project follows with its status rules (project settings' GitHub page). Both are online only
 * and server-only; nothing here is synced.
 */

/** A repository as a project follows it. */
export type ProjectRepository = GithubConnection & { id: string };

/**
 * A webhook secret, shown once after it is made, and the repository whose webhook takes it.
 * `rotated` replaces an existing secret; otherwise the webhook is still to be added on GitHub.
 */
export type GithubSetup = {
  connectionId: string;
  repository: string;
  webhookUrl: string;
  secret: string;
  rotated: boolean;
};

type Loading = { status: 'loading' | 'unavailable' | 'error' };

type ProjectState =
  | Loading
  | {
      status: 'ready';
      /** Every repository the project follows, the first it followed first. */
      connections: ProjectRepository[];
      /** The project's rules, shared by its repositories; null on a server older than them. */
      statusRules: GithubStatusRules | null;
      /**
       * A server older than workspace connections (THR-233): the project follows at most one
       * repository, changed through the project's own routes.
       */
      legacy: boolean;
      setup?: GithubSetup;
    };

/**
 * A history sync of one repository into the project, from its start until settings closes. It
 * names the repository it read, so a renamed or replaced one (a legacy server's has no id of
 * its own) does not show it.
 */
export type GithubBackfill = Pick<GithubConnection, 'repository' | 'createdAt'> &
  (
    | { status: 'running' }
    | { status: 'done'; result: GithubBackfillResult }
    | { status: 'failed'; message: string }
  );

/** The sync shown for a repository: the one last run for it as it is now. */
export function backfillOf(
  backfills: ReadonlyMap<string, GithubBackfill>,
  connection: ProjectRepository,
) {
  const run = backfills.get(connection.id);
  return run?.repository === connection.repository && run.createdAt === connection.createdAt
    ? run
    : null;
}

/** The id a legacy server's one connection goes by, since it has none of its own. */
const FIRST = 'first';

function viewOf(response: GithubConnectionResponse) {
  if (response.connections)
    return {
      connections: response.connections,
      statusRules: response.statusRules ?? response.connections[0]?.statusRules ?? null,
      legacy: false,
    };
  const first = response.connection;
  return {
    connections: first ? [{ ...first, id: first.id ?? FIRST }] : [],
    statusRules: first?.statusRules ?? null,
    legacy: true,
  };
}

/** A workspace repository as the project that follows it sees it. */
function asProjectRepository(
  repository: GithubRepositoryConnection,
  current: ProjectRepository,
): ProjectRepository {
  const { projectIds: _, ...fields } = repository;
  return {
    ...current,
    ...fields,
    // Absent from servers older than the import, and the same rule as the server's otherwise.
    ...(current.canBackfill === undefined
      ? {}
      : { canBackfill: repository.enabled && repository.hasToken }),
  };
}

const timed = (signal: AbortSignal) =>
  typeof AbortSignal.any === 'function'
    ? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    : signal;

/** An older server has no route, or no compatibility check to reach it through. */
const missing = (error: unknown) =>
  (error instanceof ApiError && error.status === 404) ||
  (error instanceof CompatibilityError && error.issue === 'server-too-old');

/**
 * A project's GitHub page: its repositories and rules. Project settings keeps a one-time secret
 * in memory until it is dismissed or the project changes, and history syncs go on while another
 * settings page is open.
 */
export function useGithubConnection(project: { id: string; workspaceId: string } | undefined) {
  const projectId = project?.id;
  const workspaceId = project?.workspaceId;
  const store = useMemo(
    () => ({
      state: createStore<ProjectState>({ status: projectId ? 'loading' : 'unavailable' }),
      backfills: createStore<ReadonlyMap<string, GithubBackfill>>(new Map()),
      revision: 0,
    }),
    [projectId],
  );
  const state = store.state.use();
  const backfills = store.backfills.use();

  const load = useCallback(
    async (signal: AbortSignal, quiet: boolean) => {
      if (!projectId) return;
      const revision = ++store.revision;
      try {
        const view = viewOf(await api.githubConnection(projectId, timed(signal)));
        if (signal.aborted || revision !== store.revision) return;
        const current = store.state.get();
        const setup =
          current.status === 'ready' &&
          current.setup &&
          view.connections.some((connection) => connection.id === current.setup?.connectionId)
            ? current.setup
            : undefined;
        store.state.set({ status: 'ready', ...view, setup });
      } catch (error) {
        if (signal.aborted || revision !== store.revision || quiet) return;
        store.state.set({ status: missing(error) ? 'unavailable' : 'error' });
      }
    },
    [store, projectId],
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

  const ready = () => {
    const current = store.state.get();
    if (current.status !== 'ready') throw new Error('GitHub settings are not loaded');
    return current;
  };
  /** Applies an answer, which supersedes any request still on its way. */
  const apply = (change: Partial<Extract<ProjectState, { status: 'ready' }>>) => {
    store.revision++;
    store.state.set({ ...ready(), ...change });
  };
  const applyView = (response: GithubConnectionResponse, setup?: GithubSetup) =>
    apply({ ...viewOf(response), setup });
  const replace = (connection: ProjectRepository) =>
    apply({
      connections: ready().connections.map((item) =>
        item.id === connection.id ? connection : item,
      ),
    });
  const forgetBackfill = (connectionId: string) => {
    const next = new Map(store.backfills.get());
    if (next.delete(connectionId)) store.backfills.set(next);
  };
  const byId = (connectionId: string) => {
    const found = ready().connections.find((item) => item.id === connectionId);
    if (!found) throw new Error('The project does not follow that repository');
    return found;
  };

  return {
    state,
    backfills,
    retry: () => store.state.set({ status: 'loading' }),
    refresh,
    dismissSecret: () => {
      if (store.state.get().status === 'ready') apply({ setup: undefined });
    },

    /** Follows one of the workspace's repositories. */
    async bind(connectionId: string) {
      if (!projectId) return;
      applyView(await api.bindGithubRepository(projectId, connectionId));
    },
    /**
     * Connects a repository the workspace does not have yet and follows it, showing its secret
     * once. On a legacy server, a repository the workspace has is followed with no secret.
     */
    async connect(body: CreateGithubRepositoryConnection) {
      if (!projectId || !workspaceId) return;
      if (ready().legacy) {
        const { projectIds: _, ...fields } = body;
        const made = await api.createGithubConnection(projectId, fields);
        const connection = { ...made.connection, id: made.connection.id ?? FIRST };
        apply({
          connections: [connection],
          statusRules: connection.statusRules ?? null,
          setup:
            made.secret === null
              ? undefined
              : {
                  connectionId: connection.id,
                  repository: connection.repository,
                  webhookUrl: connection.webhookUrl,
                  secret: made.secret,
                  rotated: false,
                },
        });
        return;
      }
      const made = await api.createGithubRepository(workspaceId, {
        ...body,
        projectIds: [projectId],
      });
      const setup: GithubSetup = {
        connectionId: made.connection.id,
        repository: made.connection.repository,
        webhookUrl: made.connection.webhookUrl,
        secret: made.secret,
        rotated: false,
      };
      // The secret is shown once, so it is kept however the project's view is read back.
      try {
        applyView(await api.githubConnection(projectId, AbortSignal.timeout(10_000)), setup);
      } catch {
        apply({ setup });
        refresh();
      }
    },
    /** Stops following a repository, which stays the workspace's. */
    async unbind(connectionId: string) {
      if (!projectId) return;
      if (ready().legacy) {
        await api.deleteGithubConnection(projectId);
        apply({ connections: [], statusRules: null, setup: undefined });
        forgetBackfill(connectionId);
        return;
      }
      applyView(await api.unbindGithubRepository(projectId, connectionId));
      forgetBackfill(connectionId);
    },
    /** Changes a repository for every project that follows it. */
    async update(connectionId: string, changes: UpdateGithubRepositoryConnection) {
      if (!projectId || !workspaceId) return;
      const current = byId(connectionId);
      if (ready().legacy) {
        const { connection } = await api.updateGithubConnection(projectId, changes);
        if (connection) replace({ ...connection, id: current.id });
        return;
      }
      const { connection } = await api.updateGithubRepository(workspaceId, connectionId, changes);
      replace(asProjectRepository(connection, current));
    },
    async rotateSecret(connectionId: string) {
      if (!projectId || !workspaceId) return;
      const current = byId(connectionId);
      const { secret, connection } = ready().legacy
        ? await api.rotateGithubSecret(projectId)
        : await api.rotateGithubRepositorySecret(workspaceId, connectionId);
      const next = { ...current, webhookUrl: connection.webhookUrl };
      apply({
        connections: ready().connections.map((item) => (item.id === current.id ? next : item)),
        setup: {
          connectionId,
          repository: next.repository,
          webhookUrl: next.webhookUrl,
          secret,
          rotated: true,
        },
      });
    },
    async rotateUrl(connectionId: string) {
      if (!projectId || !workspaceId) return;
      const current = byId(connectionId);
      const { connection } = ready().legacy
        ? await api.rotateGithubUrl(projectId)
        : await api.rotateGithubRepositoryUrl(workspaceId, connectionId);
      if (connection) replace({ ...current, webhookUrl: connection.webhookUrl });
    },
    /**
     * Saves the rules named (ADR 0017); null turns one off and a rule left out keeps its
     * status. Rejects with the server's 400 when a status is not the project's.
     */
    async saveRules(rules: Partial<GithubStatusRules>) {
      if (!projectId) return;
      if (ready().legacy) {
        const { connection } = await api.updateGithubConnection(projectId, { statusRules: rules });
        apply({ statusRules: connection?.statusRules ?? ready().statusRules });
        return;
      }
      const { statusRules } = await api.updateGithubStatusRules(projectId, rules);
      apply({ statusRules });
    },
    /**
     * Imports one repository's past pull requests and releases (ADR 0017). Offer it by the
     * connection's `canBackfill`. Resolves whether it finished.
     */
    async startBackfill(connectionId: string) {
      if (!projectId) return false;
      const legacy = ready().legacy;
      const { repository, createdAt } = byId(connectionId);
      const set = (run: GithubBackfill) =>
        store.backfills.set(new Map(store.backfills.get()).set(connectionId, run));
      const run: GithubBackfill = { repository, createdAt, status: 'running' };
      set(run);
      let outcome: GithubBackfill;
      try {
        outcome = {
          repository,
          createdAt,
          status: 'done',
          result: await api.backfillGithub(projectId, legacy ? undefined : connectionId),
        };
      } catch (error) {
        outcome = { repository, createdAt, status: 'failed', message: backfillErrorMessage(error) };
        // It may have been refused because the repository is no longer what this page shows.
        refresh();
      }
      if (store.backfills.get().get(connectionId) === run) set(outcome);
      return outcome.status === 'done';
    },
  };
}

export const GithubConnectionContext = createContext<ReturnType<typeof useGithubConnection> | null>(
  null,
);

type WorkspaceState =
  | Loading
  | { status: 'ready'; connections: GithubRepositoryConnection[]; setup?: GithubSetup };

const byRepository = (a: GithubRepositoryConnection, b: GithubRepositoryConnection) =>
  a.repository.toLowerCase().localeCompare(b.repository.toLowerCase()) || a.id.localeCompare(b.id);

/**
 * A workspace's repositories (Settings → GitHub), which its projects follow. Settings asks once
 * when it opens, so the page is listed only where the server has it, and a project's GitHub page
 * can offer the repositories it does not follow yet.
 */
export function useWorkspaceGithub(workspaceId: string | undefined) {
  const store = useMemo(
    () => ({
      state: createStore<WorkspaceState>({ status: workspaceId ? 'loading' : 'unavailable' }),
      revision: 0,
    }),
    [workspaceId],
  );
  const state = store.state.use();

  const load = useCallback(
    async (signal: AbortSignal, quiet: boolean) => {
      if (!workspaceId) return;
      const revision = ++store.revision;
      try {
        const { connections } = await api.githubRepositories(workspaceId, timed(signal));
        if (signal.aborted || revision !== store.revision) return;
        const current = store.state.get();
        const setup =
          current.status === 'ready' &&
          connections.some((connection) => connection.id === current.setup?.connectionId)
            ? current.setup
            : undefined;
        store.state.set({ status: 'ready', connections, setup });
      } catch (error) {
        if (signal.aborted || revision !== store.revision || quiet) return;
        store.state.set({ status: missing(error) ? 'unavailable' : 'error' });
      }
    },
    [store, workspaceId],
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

  const apply = (
    change: (connections: GithubRepositoryConnection[]) => GithubRepositoryConnection[],
    setup?: GithubSetup,
  ) => {
    const current = store.state.get();
    if (current.status !== 'ready') return;
    store.revision++;
    store.state.set({
      status: 'ready',
      connections: change(current.connections).sort(byRepository),
      setup: setup ?? current.setup,
    });
  };
  const put = (connection: GithubRepositoryConnection, setup?: GithubSetup) =>
    apply(
      (connections) => [...connections.filter((item) => item.id !== connection.id), connection],
      setup,
    );
  const setupOf = (connection: GithubRepositoryConnection, secret: string, rotated: boolean) => ({
    connectionId: connection.id,
    repository: connection.repository,
    webhookUrl: connection.webhookUrl,
    secret,
    rotated,
  });

  return {
    state,
    retry: () => store.state.set({ status: 'loading' }),
    refresh,
    dismissSecret: () => {
      const current = store.state.get();
      if (current.status === 'ready') store.state.set({ ...current, setup: undefined });
    },
    async create(body: CreateGithubRepositoryConnection) {
      if (!workspaceId) return;
      const { secret, connection } = await api.createGithubRepository(workspaceId, body);
      put(connection, setupOf(connection, secret, false));
    },
    async update(connectionId: string, changes: UpdateGithubRepositoryConnection) {
      if (!workspaceId) return;
      put((await api.updateGithubRepository(workspaceId, connectionId, changes)).connection);
    },
    async remove(connectionId: string) {
      if (!workspaceId) return;
      await api.deleteGithubRepository(workspaceId, connectionId);
      apply((connections) => connections.filter((item) => item.id !== connectionId));
    },
    async rotateSecret(connectionId: string) {
      if (!workspaceId) return;
      const { secret, connection } = await api.rotateGithubRepositorySecret(
        workspaceId,
        connectionId,
      );
      put(connection, setupOf(connection, secret, true));
    },
    async rotateUrl(connectionId: string) {
      if (!workspaceId) return;
      put((await api.rotateGithubRepositoryUrl(workspaceId, connectionId)).connection);
    },
  };
}

export const WorkspaceGithubContext = createContext<ReturnType<typeof useWorkspaceGithub> | null>(
  null,
);

/** The workspace's repositories a project does not follow yet, to follow in one tap. */
export function unfollowedRepositories(
  workspace: readonly GithubRepositoryConnection[],
  projectId: string,
) {
  return workspace.filter((connection) => !connection.projectIds.includes(projectId));
}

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

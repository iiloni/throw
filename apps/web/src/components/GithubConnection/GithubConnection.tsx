import { Link } from '@tanstack/react-router';
import type { GithubRepositoryConnection, Project, Status } from '@throw/shared';
import { FolderGit2, Plus, Unplug } from 'lucide-react';
import { useContext, useState } from 'react';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import {
  GithubConnectionContext,
  type ProjectRepository,
  unfollowedRepositories,
  WorkspaceGithubContext,
} from '@/lib/githubSettings';
import { haptics } from '@/lib/haptics';
import { NewRepositoryForm } from './ConnectionForms';
import { GithubHistory } from './History';
import {
  accessLabel,
  Confirm,
  RemoveRow,
  RepositorySection,
  useRefreshOnFocus,
} from './Repository';
import { GithubStatusRules } from './StatusRules';
import { SecretSurface } from './WebhookSetup';

/** Names of projects, as a sentence lists them: `A`, `A and B`, `A, B and C`. */
export function projectNames(ids: readonly string[], projects: readonly Project[]) {
  // In the order the workspace lists its projects; those not listed (in the trash) are counted.
  const known = projects.filter((project) => ids.includes(project.id)).map(({ name }) => name);
  const unknown = ids.length - known.length;
  const all = unknown ? [...known, `${unknown} more`] : known;
  if (all.length <= 1) return all[0] ?? '';
  return `${all.slice(0, -1).join(', ')} and ${all.at(-1)}`;
}

/**
 * A project's GitHub page (ADR 0017): the workspace's repositories it follows, each with its
 * switch, last delivery, history sync and webhook, the project's status rules, which they all
 * share, and what it can follow next: a repository the workspace already connects in one tap,
 * or a new one connected and followed at once.
 */
export function GithubConnectionSettings({
  project,
  projects,
  statuses,
}: {
  project: Pick<Project, 'id' | 'workspaceId'>;
  /** The workspace's projects, to name the others that follow a repository. */
  projects: readonly Project[];
  /** The project's statuses, for its status rules, or null while they first load. */
  statuses: readonly Status[] | null;
}) {
  const settings = useContext(GithubConnectionContext);
  const workspace = useContext(WorkspaceGithubContext);
  useRefreshOnFocus(settings?.refresh);
  if (!settings) return null;
  const { state, retry, dismissSecret } = settings;
  if (state.status !== 'ready')
    return (
      <SettingsSection title="GitHub">
        {state.status === 'loading' ? (
          <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
            Loading the GitHub connection…
          </p>
        ) : state.status === 'unavailable' ? (
          <SettingsRow label="GitHub needs a newer Throw server" />
        ) : (
          <SettingsRow
            label="Could not load the GitHub connection"
            description="Check your connection and try again."
          >
            <Button type="button" variant="secondary" onClick={retry}>
              Retry
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>
    );

  const repositories =
    !state.legacy && workspace?.state.status === 'ready' ? workspace.state.connections : null;
  const othersOf = (connection: ProjectRepository) =>
    repositories
      ?.find((item) => item.id === connection.id)
      ?.projectIds.filter((id) => id !== project.id) ?? [];
  const several = state.connections.length > 1;
  // The workspace's list names who follows what, so it changes with each binding here.
  const changed = () => workspace?.refresh();

  return (
    <div className="flex flex-col gap-6">
      {state.connections.map((connection) => {
        const others = othersOf(connection);
        return (
          <FollowedRepository
            key={connection.id}
            connection={connection}
            legacy={state.legacy}
            others={others.length ? projectNames(others, projects) : null}
            onChanged={changed}
          />
        );
      })}

      {state.connections.length > 0 && (
        <GithubStatusRules
          rules={state.statusRules}
          enabled={state.connections.some((connection) => connection.enabled)}
          several={several}
          statuses={statuses}
        />
      )}

      {!state.legacy &&
      state.connections.length === 0 &&
      (workspace?.state.status === 'loading' || workspace?.state.status === 'error') ? (
        // Whether the workspace already connects a repository is not known yet.
        workspace.state.status === 'loading' ? (
          <SettingsSection title="Add a repository">
            <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
              Loading the workspace’s repositories…
            </p>
          </SettingsSection>
        ) : (
          <SettingsSection title="Add a repository">
            <SettingsRow
              label="Could not load the workspace’s repositories"
              description="Check your connection and try again."
            >
              <Button type="button" variant="secondary" onClick={workspace.retry}>
                Retry
              </Button>
            </SettingsRow>
          </SettingsSection>
        )
      ) : (
        (!state.legacy || state.connections.length === 0) && (
          <AddRepository
            project={project}
            projects={projects}
            followed={state.connections}
            repositories={repositories}
            legacy={state.legacy}
            onChanged={changed}
          />
        )
      )}

      {state.setup && <SecretSurface setup={state.setup} onDone={dismissSecret} />}
    </div>
  );
}

function FollowedRepository({
  connection,
  legacy,
  others,
  onChanged,
}: {
  connection: ProjectRepository;
  legacy: boolean;
  /** The other projects that follow it, by name, or null for none. */
  others: string | null;
  onChanged: () => void;
}) {
  const settings = useContext(GithubConnectionContext)!;
  const [leaving, setLeaving] = useState(false);
  return (
    <>
      <RepositorySection
        connection={connection}
        shared={others !== null}
        description={others ? `Also followed by ${others}.` : undefined}
        actions={{
          update: async (changes) => {
            await settings.update(connection.id, changes);
            onChanged();
          },
          rotateSecret: async () => {
            await settings.rotateSecret(connection.id);
            onChanged();
          },
          rotateUrl: async () => {
            await settings.rotateUrl(connection.id);
            onChanged();
          },
          refresh: settings.refresh,
        }}
        footer={
          <RemoveRow
            icon={Unplug}
            label={legacy ? 'Disconnect GitHub' : 'Stop following'}
            onClick={() => setLeaving(true)}
          />
        }
      >
        {(addToken) => <GithubHistory connection={connection} onAddToken={addToken} />}
      </RepositorySection>
      {leaving &&
        (legacy ? (
          <Confirm
            title={`Disconnect ${connection.repository}?`}
            body={`Throw forgets the secret${connection.hasToken ? ' and the access token' : ''}${connection.statusRules ? ' and the status rules' : ''}, and the webhook URL stops answering. Delete the webhook on GitHub as well.`}
            action="Disconnect"
            busyAction="Disconnecting…"
            destructive
            onConfirm={async () => {
              await settings.unbind(connection.id);
              haptics.warning();
            }}
            onClose={() => setLeaving(false)}
          />
        ) : (
          <Confirm
            title={`Stop following ${connection.repository}?`}
            body={
              <>
                Its pull requests and issues stop updating this project’s tasks; links already made
                stay. The repository stays connected to the workspace
                {others ? ` for ${others}` : ''}, and can be followed again here or removed in the
                workspace’s GitHub settings.
              </>
            }
            action="Stop following"
            busyAction="Stopping…"
            destructive
            onConfirm={async () => {
              await settings.unbind(connection.id);
              haptics.warning();
              onChanged();
            }}
            onClose={() => setLeaving(false)}
          />
        ))}
    </>
  );
}

/**
 * What the project can follow next. A repository the workspace already connects is followed
 * in one tap, with nothing more to choose, since its access and webhook are the workspace's; a
 * new one is connected apart from that, with its access, and followed at once.
 */
function AddRepository({
  project,
  projects,
  followed,
  repositories,
  legacy,
  onChanged,
}: {
  project: Pick<Project, 'id' | 'workspaceId'>;
  projects: readonly Project[];
  followed: readonly ProjectRepository[];
  /** The workspace's repositories, or null while unknown or on a legacy server. */
  repositories: readonly GithubRepositoryConnection[] | null;
  legacy: boolean;
  onChanged: () => void;
}) {
  const settings = useContext(GithubConnectionContext)!;
  const [connecting, setConnecting] = useState(false);
  const [binding, setBinding] = useState<string | null>(null);
  const [error, setError] = useState('');
  const available = repositories ? unfollowedRepositories(repositories, project.id) : [];
  const existing = [
    ...followed.map((item) => item.repository),
    ...available.map((item) => item.repository),
  ];
  const form = (onCancel?: () => void) => (
    <NewRepositoryForm
      existing={existing}
      existingHint={(repository) =>
        followed.some((item) => item.repository === repository)
          ? `This project already follows ${repository}.`
          : `The workspace already connects ${repository}. Follow it from the list instead.`
      }
      submitLabel={followed.length ? 'Connect and follow' : 'Connect repository'}
      onSubmit={async (body) => {
        await settings.connect(body);
        setConnecting(false);
        onChanged();
      }}
      onCancel={onCancel}
    />
  );
  const manage = legacy ? null : (
    <>
      {' '}
      Repositories belong to the workspace; manage them all in{' '}
      <Link
        to="/w/$workspaceId/github"
        params={{ workspaceId: project.workspaceId }}
        className="text-brand-link underline-offset-2 hover:underline"
      >
        its GitHub settings
      </Link>
      .
    </>
  );

  // Nothing to choose from: the form itself, as the first connection always was.
  if (available.length === 0 && followed.length === 0)
    return (
      <SettingsSection
        title="Connect a repository"
        description={
          <>
            Link this project’s tasks to pull requests and issues. GitHub sends Throw signed
            webhooks, and Throw checks each one’s signature and repository before using it.
            {manage}
          </>
        }
      >
        <div className="p-4">{form()}</div>
      </SettingsSection>
    );

  async function bind(connection: GithubRepositoryConnection) {
    setBinding(connection.id);
    setError('');
    try {
      await settings.bind(connection.id);
      haptics.success();
      onChanged();
    } catch {
      setError(`Could not follow ${connection.repository}. Try again.`);
    } finally {
      setBinding(null);
    }
  }

  return (
    <SettingsSection
      title={
        available.length === 0
          ? 'Add a repository'
          : followed.length
            ? 'Follow another repository'
            : 'Follow a repository'
      }
      description={
        <>
          A project can follow any number of repositories; its status rules apply to all of them.
          {manage}
        </>
      }
    >
      {available.map((connection) => (
        <SettingsRow
          key={connection.id}
          icon={FolderGit2}
          label={<span className="break-all">{connection.repository}</span>}
          description={[
            accessLabel(connection.authMode),
            connection.enabled ? null : 'Off',
            connection.projectIds.length
              ? `Followed by ${projectNames(connection.projectIds, projects)}`
              : null,
          ]
            .filter(Boolean)
            .join(' · ')}
        >
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 shrink-0 rounded-xl bg-foreground/[0.06] hover:bg-foreground/[0.09]"
            aria-label={`Follow ${connection.repository}`}
            disabled={binding !== null}
            onClick={() => void bind(connection)}
          >
            {binding === connection.id ? 'Following…' : 'Follow'}
          </Button>
        </SettingsRow>
      ))}
      {error && (
        <p role="alert" className="px-4 py-3 text-destructive text-sm">
          {error}
        </p>
      )}
      <button
        type="button"
        onClick={() => {
          haptics.toggle();
          setConnecting(true);
        }}
        className="flex min-h-14 w-full items-center gap-3 px-4 py-3 text-left font-medium outline-none transition-colors duration-200 last:rounded-b-2xl first:rounded-t-2xl active:bg-foreground/[0.04] focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        <Plus className="size-5 shrink-0 text-muted-foreground" aria-hidden />
        Connect a new repository
      </button>
      <ManagementSurface
        open={connecting}
        title="Connect a new repository"
        onClose={() => setConnecting(false)}
        fit
      >
        <div className="flex flex-col gap-4 pb-1">
          <p className="text-muted-foreground text-sm">
            The workspace connects it, and this project follows it. Other projects can follow it
            later without setting up GitHub again.
          </p>
          {connecting && form(() => setConnecting(false))}
        </div>
      </ManagementSurface>
    </SettingsSection>
  );
}

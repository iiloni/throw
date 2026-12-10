import { Link } from '@tanstack/react-router';
import type {
  CreateGithubRepositoryConnection,
  GithubRepositoryConnection,
  Project,
} from '@throw/shared';
import { Check, Plus, Trash2 } from 'lucide-react';
import { useContext, useState } from 'react';
import { NewRepositoryForm } from '@/components/GithubConnection/ConnectionForms';
import { projectNames } from '@/components/GithubConnection/GithubConnection';
import {
  Confirm,
  RemoveRow,
  RepositorySection,
  useRefreshOnFocus,
} from '@/components/GithubConnection/Repository';
import { SecretSurface } from '@/components/GithubConnection/WebhookSetup';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { GithubConnectionContext, WorkspaceGithubContext } from '@/lib/githubSettings';
import { haptics } from '@/lib/haptics';
import { cn } from '@/lib/utils';

/**
 * Settings → GitHub for one workspace (ADR 0017, THR-233): the repositories it connects, each
 * once, with their access, switch, last delivery and webhook, and the projects that follow
 * each. A repository is connected here, or from a project's GitHub page, which also follows it;
 * projects follow and stop following from their own pages. `projects` are the workspace's
 * active ones.
 */
export function WorkspaceGithubSettings({ projects }: { projects: readonly Project[] }) {
  const workspace = useContext(WorkspaceGithubContext);
  // The project page open beside this one shows the same repositories.
  const project = useContext(GithubConnectionContext);
  const [creating, setCreating] = useState(false);
  useRefreshOnFocus(workspace?.refresh);
  if (!workspace) return null;
  const { state } = workspace;
  const changed = () => project?.refresh();

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Repositories"
        description="The workspace connects each repository once, with one webhook on GitHub. Any of its projects can follow it from the project’s GitHub settings, and share its access and switch."
      >
        {state.status === 'ready' ? (
          <>
            {state.connections.length === 0 && (
              <SettingsRow
                label="No repositories yet"
                description="Connect one here, or from a project’s GitHub settings."
              />
            )}
            <div className="px-4 py-2">
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-0"
                onClick={() => {
                  haptics.toggle();
                  setCreating(true);
                }}
              >
                <Plus aria-hidden /> Connect a repository
              </Button>
            </div>
          </>
        ) : state.status === 'loading' ? (
          <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
            Loading repositories…
          </p>
        ) : state.status === 'unavailable' ? (
          <SettingsRow label="Workspace repositories need a newer Throw server" />
        ) : (
          <SettingsRow
            label="Could not load repositories"
            description="Check your connection and try again."
          >
            <Button type="button" variant="secondary" onClick={workspace.retry}>
              Retry
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>

      {state.status === 'ready' &&
        state.connections.map((connection) => (
          <WorkspaceRepository
            key={connection.id}
            connection={connection}
            projects={projects}
            onChanged={changed}
          />
        ))}

      {creating && state.status === 'ready' && (
        <ManagementSurface open title="Connect a repository" onClose={() => setCreating(false)} fit>
          <CreateRepository
            existing={state.connections.map((item) => item.repository)}
            onCreate={workspace.create}
            projects={projects}
            onDone={() => {
              setCreating(false);
              changed();
            }}
            onCancel={() => setCreating(false)}
          />
        </ManagementSurface>
      )}

      {state.status === 'ready' && state.setup && (
        <SecretSurface setup={state.setup} onDone={workspace.dismissSecret} />
      )}
    </div>
  );
}

/** Drawn in the drawer on a phone, outside this page's contexts, so it is handed its action. */
function CreateRepository({
  existing,
  projects,
  onCreate,
  onDone,
  onCancel,
}: {
  existing: readonly string[];
  projects: readonly Project[];
  onCreate: (body: CreateGithubRepositoryConnection) => Promise<void>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [chosen, setChosen] = useState<readonly string[]>([]);
  return (
    <div className="flex flex-col gap-4 pb-1">
      <p className="text-muted-foreground text-sm">
        GitHub sends Throw signed webhooks, and Throw checks each one’s signature and repository
        before using it.
      </p>
      <NewRepositoryForm
        existing={existing}
        existingHint={(repository) => `The workspace already connects ${repository}.`}
        onSubmit={async (body) => {
          await onCreate({ ...body, projectIds: [...chosen] });
          onDone();
        }}
        onCancel={onCancel}
      >
        {projects.length > 0 && (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 font-medium text-sm">Followed by</legend>
            <div className="flex flex-wrap gap-1.5">
              {projects.map((project) => {
                const on = chosen.includes(project.id);
                return (
                  <label
                    key={project.id}
                    className={cn(
                      'flex min-h-10 cursor-pointer select-none items-center gap-2 rounded-full px-3 text-sm transition-colors duration-200 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/60',
                      on
                        ? 'bg-foreground text-background'
                        : 'bg-foreground/[0.06] hover:bg-foreground/[0.09]',
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => {
                        haptics.selection();
                        setChosen((current) =>
                          on ? current.filter((id) => id !== project.id) : [...current, project.id],
                        );
                      }}
                      className="sr-only"
                    />
                    {on ? (
                      <Check className="size-4 shrink-0" aria-hidden />
                    ) : (
                      <span data-color={project.color} className="flex shrink-0 text-tint-accent">
                        <ProjectIcon name={project.icon} className="size-4" />
                      </span>
                    )}
                    <span className="truncate">{project.name}</span>
                  </label>
                );
              })}
            </div>
            <p className="text-muted-foreground text-xs">
              Projects can also follow it later from their own GitHub settings.
            </p>
          </fieldset>
        )}
      </NewRepositoryForm>
    </div>
  );
}

function WorkspaceRepository({
  connection,
  projects,
  onChanged,
}: {
  connection: GithubRepositoryConnection;
  projects: readonly Project[];
  onChanged: () => void;
}) {
  const workspace = useContext(WorkspaceGithubContext)!;
  const [deleting, setDeleting] = useState(false);
  const followers = connection.projectIds;
  const names = projectNames(followers, projects);
  // In the order the workspace lists its projects; one in the trash is left out.
  const following = projects.filter((project) => followers.includes(project.id));
  return (
    <>
      <RepositorySection
        connection={connection}
        shared={followers.length > 1}
        actions={{
          update: async (changes) => {
            await workspace.update(connection.id, changes);
            onChanged();
          },
          rotateSecret: async () => {
            await workspace.rotateSecret(connection.id);
            onChanged();
          },
          rotateUrl: async () => {
            await workspace.rotateUrl(connection.id);
            onChanged();
          },
          refresh: workspace.refresh,
        }}
        footer={
          <RemoveRow icon={Trash2} label="Delete repository" onClick={() => setDeleting(true)} />
        }
      >
        {() => (
          <div className="flex flex-col gap-2 px-4 py-3.5" data-testid="github-followers">
            <p className="text-muted-foreground text-xs">Followed by</p>
            {following.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                {followers.length
                  ? 'Only projects in the trash. Deliveries are ignored until another follows it from its GitHub settings.'
                  : 'No project yet. Deliveries are ignored until one follows it from its GitHub settings.'}
              </p>
            ) : (
              <ul className="flex flex-wrap gap-1.5">
                {following.map((project) => {
                  return (
                    <li key={project.id} className="flex min-w-0">
                      <Link
                        to="/w/$workspaceId/p/$projectId/settings"
                        params={{ workspaceId: project.workspaceId, projectId: project.id }}
                        search={{ section: 'github' }}
                        className="flex h-8 min-w-0 items-center gap-1.5 rounded-full bg-foreground/[0.06] px-3 text-sm outline-none transition-colors hover:bg-foreground/[0.09] focus-visible:ring-[3px] focus-visible:ring-ring/60"
                      >
                        <span data-color={project.color} className="flex shrink-0 text-tint-accent">
                          <ProjectIcon name={project.icon} className="size-4" />
                        </span>
                        <span className="truncate">{project.name}</span>
                      </Link>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </RepositorySection>
      {deleting && (
        <Confirm
          title={`Delete ${connection.repository}?`}
          body={
            <>
              {followers.length > 0 && (
                <p className="mb-2 font-medium text-foreground">
                  {names} {followers.length === 1 ? 'follows' : 'follow'} it and will stop following
                  it.
                </p>
              )}
              <p>
                Throw forgets the secret{connection.hasToken ? ' and the access token' : ''}, and
                the webhook URL stops answering. Links already made stay on their tasks. Delete the
                webhook on GitHub as well.
              </p>
            </>
          }
          action="Delete"
          busyAction="Deleting…"
          destructive
          onConfirm={async () => {
            await workspace.remove(connection.id);
            haptics.warning();
            onChanged();
          }}
          onClose={() => setDeleting(false)}
        />
      )}
    </>
  );
}

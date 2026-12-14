import type { Project, Workspace } from '@throw/shared';
import { Layers, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { ReorderList } from '@/components/ReorderList/ReorderList';
import { SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { WorkflowInstructions } from '@/components/WorkflowInstructions/WorkflowInstructions';
import { useMcpInstructionWritesSupport } from '@/lib/compatibility';
import { haptics } from '@/lib/haptics';
import { moveProject } from '@/lib/projects';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { moveWorkspace, renameWorkspace, setWorkspaceInstructions } from '@/lib/workspaces';

export function WorkspaceSettings({
  workspace,
  workspaces,
  projects,
  trashed,
  onDelete,
}: {
  workspace: Workspace;
  /** Every workspace of the user's, in order. */
  workspaces: readonly Workspace[];
  /** This workspace's projects outside the trash, in order. */
  projects: readonly Project[];
  /** How many of its projects are in the trash, which go with it too. */
  trashed: number;
  /** Deletes the workspace and leaves it. */
  onDelete: () => void;
}) {
  const instructionWrites = useMcpInstructionWritesSupport();
  return (
    <div className="flex flex-col gap-6">
      <WorkspaceName workspace={workspace} />
      {projects.length > 1 && (
        <SettingsSection
          title="Projects"
          description="The order they’re listed in your navigation."
        >
          <ReorderList label="Project order" items={projects} move={moveProject}>
            {(project) => (
              <>
                <span
                  data-color={project.color}
                  className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-tint text-tint-accent"
                >
                  <ProjectIcon name={project.icon} className="size-4" />
                </span>
                <span className="min-w-0 flex-1 break-words font-medium">{project.name}</span>
              </>
            )}
          </ReorderList>
        </SettingsSection>
      )}
      {workspaces.length > 1 && (
        <SettingsSection
          title="Workspaces"
          description="The order of your workspaces in navigation."
        >
          <ReorderList label="Workspace order" items={workspaces} move={moveWorkspace}>
            {(item) => (
              <>
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.07]">
                  <Layers aria-hidden className="size-4" />
                </span>
                <span className="min-w-0 flex-1 break-words font-medium">
                  {item.name}
                  {item.id === workspace.id && (
                    <span className="ml-2 inline-block translate-y-[-1px] rounded-full bg-foreground/[0.08] px-2 py-0.5 align-middle font-semibold text-[0.6875rem] text-muted-foreground">
                      This workspace
                    </span>
                  )}
                </span>
              </>
            )}
          </ReorderList>
        </SettingsSection>
      )}
      <WorkflowInstructions
        value={workspace.instructions}
        placeholder="How you run your boards: when to move a task, how to write one, what to leave alone."
        description={
          <>
            Agents read these when they connect. Each project can add its own instructions.
            {instructionWrites && ' Agents with Full access to every project can edit them.'}
          </>
        }
        onSave={(text) => setWorkspaceInstructions(workspace.id, text)}
      />
      <DeleteWorkspace
        workspace={workspace}
        projects={projects.length + trashed}
        last={workspaces.length <= 1}
        onDelete={onDelete}
      />
    </div>
  );
}

/** Saved when it is left or entered, as a project's name is. */
function WorkspaceName({ workspace }: { workspace: Workspace }) {
  const [draft, setDraft] = useState<string | null>(null);
  const unsaved = draft !== null && draft.trim() !== workspace.name;
  useEffect(() => (unsaved ? holdUpdateReload() : undefined), [unsaved]);
  const commit = () => {
    if (draft === null) return;
    const name = draft.trim();
    if (name && name !== workspace.name) renameWorkspace(workspace.id, name);
    setDraft(null);
  };
  // The system's Back does not blur the field before the page goes.
  const leave = useRef(commit);
  leave.current = commit;
  useEffect(() => () => leave.current(), []);
  return (
    <SettingsSection title="Name" description="How the workspace shows in your navigation.">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          commit();
        }}
        className="flex flex-col gap-2 p-4"
      >
        <label htmlFor="workspace-name" className="font-medium text-sm">
          Workspace name
        </label>
        <Input
          id="workspace-name"
          value={draft ?? workspace.name}
          maxLength={60}
          required
          autoComplete="off"
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && draft !== null) {
              event.preventDefault();
              setDraft(null);
            }
          }}
        />
      </form>
    </SettingsSection>
  );
}

/**
 * Unlike a project, a workspace has no trash to go to: deleting it is for good. Its name is
 * typed to confirm, so a slip of the hand cannot take every project with it.
 */
function DeleteWorkspace({
  workspace,
  projects,
  last,
  onDelete,
}: {
  workspace: Workspace;
  projects: number;
  last: boolean;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const matches = typed.trim() === workspace.name.trim();
  const close = () => {
    setConfirming(false);
    setTyped('');
  };
  // Projects in the trash count: they go with it.
  const contents =
    projects === 0
      ? 'the workspace'
      : `the workspace and its ${projects === 1 ? 'project' : `${projects} projects`}, with every task, comment and history entry in them`;
  return (
    <>
      <div className="rounded-2xl bg-foreground/[0.05]">
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="flex w-full items-center justify-center gap-2 rounded-2xl p-3.5 font-medium text-destructive outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60"
        >
          <Trash2 className="size-4" aria-hidden />
          Delete workspace
        </button>
      </div>
      <ManagementSurface
        open={confirming}
        title={`Delete ${workspace.name}?`}
        fit
        initialFocusRef={field}
        onClose={close}
      >
        <form
          className="flex flex-col gap-4 pb-1"
          onSubmit={(event) => {
            event.preventDefault();
            if (!matches) return;
            haptics.warning();
            close();
            onDelete();
          }}
        >
          <p className="break-words text-muted-foreground text-sm">
            This permanently deletes {contents}. Its webhooks, agent access and GitHub connections
            go too. It skips the trash and can’t be undone.
            {last && ' You’ll be asked to create a new workspace afterwards.'}
          </p>
          <label
            htmlFor="delete-workspace-name"
            className="flex flex-col gap-2 font-medium text-sm"
          >
            <span className="break-words">Type “{workspace.name}” to confirm</span>
            <Input
              ref={field}
              id="delete-workspace-name"
              value={typed}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setTyped(event.target.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={close}>
              Keep workspace
            </Button>
            <Button type="submit" variant="destructive" disabled={!matches}>
              Delete workspace
            </Button>
          </div>
        </form>
      </ManagementSurface>
    </>
  );
}

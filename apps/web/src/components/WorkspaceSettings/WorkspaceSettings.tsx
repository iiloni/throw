import type { Workspace } from '@throw/shared';
import { useEffect, useRef, useState } from 'react';
import { SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Input } from '@/components/ui/input';
import { WorkflowInstructions } from '@/components/WorkflowInstructions/WorkflowInstructions';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { renameWorkspace, setWorkspaceInstructions } from '@/lib/workspaces';

export function WorkspaceSettings({ workspace }: { workspace: Workspace }) {
  return (
    <div className="flex flex-col gap-6">
      <WorkspaceName workspace={workspace} />
      <WorkflowInstructions
        value={workspace.instructions}
        placeholder="How you run your boards: when to move a task, how to write one, what to leave alone."
        description="Agents connected over MCP read these before they start. Each project can add its own in its settings. Agents cannot change them."
        onSave={(text) => setWorkspaceInstructions(workspace.id, text)}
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

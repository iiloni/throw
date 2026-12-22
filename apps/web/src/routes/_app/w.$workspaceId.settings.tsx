import { createFileRoute } from '@tanstack/react-router';
import { useShell } from '@/components/AppShell/shell';
import { WorkspaceSettings } from '@/components/WorkspaceSettings/WorkspaceSettings';
import { useLocalRowsReady, useProjects } from '@/lib/collections';
import { useLaunchScreenReady } from '@/lib/launchScreen';

export const Route = createFileRoute('/_app/w/$workspaceId/settings')({
  staticData: { holdsLaunchScreen: true },
  component: Page,
});
function Page() {
  const shell = useShell();
  const { projects } = useProjects();
  const localReady = useLocalRowsReady('workspaces', 'projects');
  const waiting = shell.awaitingWorkspaces;
  useLaunchScreenReady(localReady && !waiting);
  if (waiting)
    return (
      <p role="status" className="p-6">
        Loading…
      </p>
    );
  if (!shell.workspace)
    return (
      <p className="p-6">
        Workspace unavailable. Choose another workspace from the navigation menu.
      </p>
    );
  const { workspace } = shell;
  return (
    <WorkspaceSettings
      key={workspace.id}
      workspace={workspace}
      workspaces={shell.workspaces}
      projects={shell.projects}
      trashed={
        projects.filter((item) => item.workspaceId === workspace.id && item.deletedAt !== null)
          .length
      }
      onDelete={() => shell.deleteWorkspace(workspace.id)}
    />
  );
}

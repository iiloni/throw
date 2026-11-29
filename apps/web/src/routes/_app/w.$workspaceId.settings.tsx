import { createFileRoute } from '@tanstack/react-router';
import { useShell } from '@/components/AppShell/shell';
import { WorkspaceSettings } from '@/components/WorkspaceSettings/WorkspaceSettings';
import { useLocalRowsReady } from '@/lib/collections';
import { useLaunchScreenReady } from '@/lib/launchScreen';

export const Route = createFileRoute('/_app/w/$workspaceId/settings')({
  staticData: { holdsLaunchScreen: true },
  component: Page,
});
function Page() {
  const shell = useShell();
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
  return <WorkspaceSettings key={shell.workspace.id} workspace={shell.workspace} />;
}

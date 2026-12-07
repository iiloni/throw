import { createFileRoute, useNavigate, useRouterState } from '@tanstack/react-router';
import { Layers } from 'lucide-react';
import { useEffect } from 'react';
import { useShell } from '@/components/AppShell/shell';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { Button } from '@/components/ui/button';
import { useLocalRowsReady } from '@/lib/collections';
import { useLaunchScreenReady } from '@/lib/launchScreen';

export const Route = createFileRoute('/_app/')({
  staticData: { holdsLaunchScreen: true },
  component: Home,
});
function Home() {
  const shell = useShell();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const navigating = useRouterState({ select: (state) => state.isLoading });
  // A remembered route remains valid while its rows hydrate or Electric replays its log.
  const workspaceId = shell.remembered.workspaceId ?? shell.workspace?.id;
  // Straight to the remembered board, rather than through the workspace's page, which waits
  // for its projects before it can choose one (THR-214).
  const projectId = workspaceId ? shell.remembered.projects[workspaceId] : undefined;
  const localReady = useLocalRowsReady('workspaces');
  useLaunchScreenReady(localReady && !shell.awaitingWorkspaces && !workspaceId);
  useEffect(() => {
    if (pathname !== '/' || navigating || !workspaceId) return;
    if (projectId)
      void navigate({
        to: '/w/$workspaceId/p/$projectId',
        params: { workspaceId, projectId },
        search: { view: 'board' },
        replace: true,
      });
    else void navigate({ to: '/w/$workspaceId', params: { workspaceId }, replace: true });
  }, [pathname, navigating, workspaceId, projectId, navigate]);
  if (shell.awaitingWorkspaces || workspaceId)
    return (
      <p role="status" className="p-6 text-center text-muted-foreground">
        Loading…
      </p>
    );
  return (
    <EmptyState icon={Layers} title="Create a workspace">
      <p>Give your projects a place to live.</p>
      <Button className="mt-4" onClick={() => shell.openForm({ kind: 'new-workspace' })}>
        New workspace
      </Button>
    </EmptyState>
  );
}

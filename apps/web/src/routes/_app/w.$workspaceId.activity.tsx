import { createFileRoute, useNavigate } from '@tanstack/react-router';
import { Bell } from 'lucide-react';
import { useCallback } from 'react';
import { z } from 'zod';
import { Activity, type ActivitySearch } from '@/components/Activity/Activity';
import { useShell } from '@/components/AppShell/shell';
import { keepSearchOnClose } from '@/components/Board/taskUrl';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { useLocalRowsReady } from '@/lib/collections';
import { useLaunchScreenReady } from '@/lib/launchScreen';

const searchSchema = {
  tab: z.enum(['unread', 'all']).optional().catch(undefined),
  project: z.uuid().optional().catch(undefined),
  actor: z.enum(['agents', 'you', 'github', 'others']).optional().catch(undefined),
  kind: z.enum(['comments', 'status', 'other']).optional().catch(undefined),
  task: z.uuid().optional().catch(undefined),
};

export const Route = createFileRoute('/_app/w/$workspaceId/activity')({
  staticData: { holdsLaunchScreen: true },
  validateSearch: (search): ActivitySearch => ({
    tab: searchSchema.tab.parse(search.tab),
    project: searchSchema.project.parse(search.project),
    actor: searchSchema.actor.parse(search.actor),
    kind: searchSchema.kind.parse(search.kind),
    task: searchSchema.task.parse(search.task),
  }),
  component: ActivityRoute,
});

/** The workspace's activity: unread for the reader, and all of it (THR-267). */
function ActivityRoute() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const shell = useShell();
  const onSearch = useCallback(
    (change: Partial<ActivitySearch>) => {
      keepSearchOnClose();
      void navigate({
        to: '.',
        search: (prev: ActivitySearch) => ({ ...prev, ...change }),
        replace: true,
        resetScroll: false,
        viewTransition: false,
      } as unknown as Parameters<typeof navigate>[0]);
    },
    [navigate],
  );
  const localReady = useLocalRowsReady('workspaces', 'projects');
  const waiting = shell.awaitingWorkspaces || shell.awaitingProjects;
  useLaunchScreenReady(localReady && !waiting && !shell.workspace);
  if (waiting)
    return (
      <p role="status" className="p-6 text-center text-muted-foreground">
        Loading…
      </p>
    );
  if (!shell.workspace)
    return (
      <EmptyState icon={Bell} title="Workspace unavailable">
        Choose another workspace from the navigation menu.
      </EmptyState>
    );
  return (
    <Activity
      key={shell.workspace.id}
      workspaceId={shell.workspace.id}
      projects={shell.projects}
      search={search}
      onSearch={onSearch}
    />
  );
}

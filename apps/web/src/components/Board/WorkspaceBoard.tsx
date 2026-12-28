import type { Project as ProjectRow } from '@throw/shared';
import { AnimatePresence } from 'motion/react';
import { useMemo, useState } from 'react';
import { ShellMenu } from '@/components/AppShell/ShellMenu';
import { useShell } from '@/components/AppShell/shell';
import { DependencyGraph } from '@/components/DependencyGraph/DependencyGraph';
import { SyncIndicator } from '@/components/SyncIndicator/SyncIndicator';
import { useBlockersByTask } from '@/components/TaskRelations/TaskRelations';
import {
  useActivity,
  useAllTags,
  useAllTaskTags,
  useGithubReleases,
  useLocalRowsReady,
  useProjects,
  useStatuses,
  useTaskGithubLinks,
  useTaskGithubReleases,
  useTaskRelations,
  useTasks,
} from '@/lib/collections';
import { pullRequestsByTask, useShownGithubLinks } from '@/lib/githubLinks';
import { boardReleases } from '@/lib/githubReleases';
import { useLaunchScreenReady } from '@/lib/launchScreen';
import { useDesktop } from '@/lib/media';
import { useSameRows } from '@/lib/steadyRows';
import { useAwaitingSync } from '@/lib/syncStatus';
import { BoardAnnouncer } from './BoardAnnouncer';
import { boardRelations } from './blockers';
import {
  alignedWrites,
  taskScreens,
  taskWrites,
  useBoardBoundary,
  useCatchingUp,
} from './boundary';
import { DesktopBoard } from './DesktopBoard';
import { DragOverlay } from './DragOverlay';
import { alignedBoard, isAligned } from './model';
import { PhoneBoard } from './PhoneBoard';
import { secondaryTagsByTask, updatedAtByTask, workspaceBoardData } from './selection';
import { board, canOpenTask, current } from './state';
import { TaskScreen } from './TaskView';
import { useTaskUrl } from './taskUrl';
import { WorkspaceDesktopBoard } from './WorkspaceDesktopBoard';
import { WorkspacePhoneBoard } from './WorkspacePhoneBoard';
import { BoardTaskProviders, useWorkspaceTaskContent } from './workspaceTasks';

/**
 * Every project of a workspace on one board, adapted at this boundary as the project board
 * is: cards in their project's color, and moves that go to each card's own project's statuses
 * (spec, "The cross-project board"). Where the projects it shows share their statuses, it is
 * their board in a project board's layout (`alignedBoard`); where they differ, its columns
 * mirror what they share and gather the rest by category.
 */
export function WorkspaceBoard({
  workspaceId,
  projects: given,
  task,
  onCreate,
  onCaptureTitle,
}: {
  workspaceId: string;
  projects: ProjectRow[];
  /** The task in the URL's `task` parameter. */
  task?: string;
  onCreate: () => void;
  /** Words the phone's search found no task for, for capture to ask which project they go to. */
  onCaptureTitle: (title: string) => void;
}) {
  // The shell filters its projects afresh on each render, and the board adapting them again would render
  // the shell again.
  const projects = useSameRows(given);
  const graph = useShell().view === 'graph';
  const { statuses, isLoading: loadingStatuses } = useStatuses();
  const { tasks, isLoading: loadingTasks } = useTasks();
  const { tags } = useAllTags();
  const { taskTags } = useAllTaskTags();
  const secondaryTags = useMemo(() => secondaryTagsByTask(taskTags), [taskTags]);
  const activity = useActivity();
  const updates = useMemo(() => updatedAtByTask(activity), [activity]);
  const phone = !useDesktop();
  const blockers = useBlockersByTask();
  const { relations } = useTaskRelations();
  const { links: githubLinks } = useTaskGithubLinks();
  const shownGithub = useShownGithubLinks(githubLinks);
  const pulls = useMemo(() => pullRequestsByTask(shownGithub), [shownGithub]);
  const { releases } = useGithubReleases();
  const { bindings } = useTaskGithubReleases();
  const { projects: allProjects, isLoading: loadingProjects } = useProjects();
  const linked = useMemo(
    () => boardRelations(blockers, relations, tasks, allProjects),
    [blockers, relations, tasks, allProjects],
  );
  const state = board.use();
  const data = useMemo(() => {
    const own = workspaceBoardData(
      workspaceId,
      projects,
      statuses,
      tasks,
      tags,
      secondaryTags,
      updates,
    );
    return {
      ...own,
      relations: linked,
      releases: boardReleases(
        own.tasks.map((row) => row.id),
        releases,
        bindings,
        shownGithub,
      ),
    };
  }, [
    workspaceId,
    projects,
    statuses,
    tasks,
    tags,
    secondaryTags,
    updates,
    linked,
    releases,
    bindings,
    shownGithub,
  ]);
  // The scope the board holds for this workspace, once it holds this workspace.
  const scope = state.projectId === data.project.id ? state.filter.projectIds : null;
  const aligned = scope && alignedBoard(data, scope);
  const shown = aligned ?? data;
  const writes = useMemo(
    () => (aligned && scope ? alignedWrites(data, scope) : taskWrites),
    [aligned, data, scope],
  );
  const awaiting = useAwaitingSync(loadingStatuses, data.project.statuses.length);
  const awaitingTasks = useAwaitingSync(loadingTasks, data.tasks.length);
  const catchingUp = useCatchingUp(loadingProjects || loadingStatuses || loadingTasks);
  // Search on a phone stays open while a project chosen from it changes the board's layout.
  const [searchOpen, setSearchOpen] = useState(false);
  const search = useMemo(() => ({ open: searchOpen, onOpen: setSearchOpen }), [searchOpen]);
  const taskContent = useWorkspaceTaskContent({ data, projects, statuses, tasks, phone });
  // New work is captured through the palette, which asks which project it belongs to.
  useBoardBoundary(shown, writes, awaitingTasks, catchingUp);
  // Whether the board holds this page's data, and whether its tasks have caught up. A linked
  // task waits for the statuses too, so opening it finds the folded column its card is in.
  const ready =
    state.projectId === data.project.id && state.actions !== null && !awaiting && !awaitingTasks;
  useTaskUrl(task, ready, !loadingTasks);
  const localReady = useLocalRowsReady(
    'workspaces',
    'projects',
    'statuses',
    'tasks',
    'tags',
    'task-tags',
    'task-relations',
  );
  const linkedTask = task && canOpenTask(task, data);
  useLaunchScreenReady(
    localReady &&
      !awaiting &&
      state.projectId === data.project.id &&
      state.actions !== null &&
      (!linkedTask || state.openTaskId === task),
  );
  if (awaiting || state.projectId !== data.project.id || state.actions === null)
    return (
      <p role="status" className="p-6 text-muted-foreground">
        Loading board…
      </p>
    );
  if (data.project.statuses.length === 0)
    return (
      <p role="status" className="p-6 text-muted-foreground">
        Connect to load this board on this device.
      </p>
    );
  const { openTask, screens } = taskScreens(data, state);
  // The layout follows what the board holds, so it never draws data meant for the other.
  const projectLayout = isAligned(current(state).project);
  const title = (
    <h1 aria-label="All projects" className="min-w-0">
      <ShellMenu phone titleClassName="text-[1.75rem]" />
    </h1>
  );
  return (
    <BoardTaskProviders taskContent={taskContent} blockers={blockers} pulls={pulls}>
      <div className="relative h-full" aria-busy={awaitingTasks}>
        {!phone && <h1 className="sr-only">All projects</h1>}
        {graph ? (
          <DependencyGraph phone={phone} title={title} syncIndicator={<SyncIndicator />} />
        ) : phone && projectLayout ? (
          <PhoneBoard
            projectMenu={title}
            syncIndicator={<SyncIndicator />}
            palette
            onCreate={onCreate}
            onCaptureTitle={onCaptureTitle}
            search={search}
          />
        ) : phone ? (
          <WorkspacePhoneBoard
            title={title}
            syncIndicator={<SyncIndicator />}
            onCreate={onCreate}
            onCaptureTitle={onCaptureTitle}
            search={search}
          />
        ) : projectLayout ? (
          <DesktopBoard />
        ) : (
          <WorkspaceDesktopBoard />
        )}
        <AnimatePresence>
          {phone &&
            screens.map((task) => (
              <TaskScreen key={task.id} task={task} covered={task !== openTask} />
            ))}
        </AnimatePresence>
        <DragOverlay />
        <BoardAnnouncer />
      </div>
    </BoardTaskProviders>
  );
}

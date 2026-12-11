import type { Project as ProjectRow } from '@throw/shared';
import { AnimatePresence } from 'motion/react';
import { useMemo, useRef, useState } from 'react';
import { ShellMenu } from '@/components/AppShell/ShellMenu';
import { useShell } from '@/components/AppShell/shell';
import { useSelectionContent } from '@/components/BulkActions/BulkActions';
import { DependencyGraph } from '@/components/DependencyGraph/DependencyGraph';
import { SyncIndicator } from '@/components/SyncIndicator/SyncIndicator';
import { type TaskPanel, taskDrawerContent } from '@/components/TaskDetails/TaskControls';
import { TaskDetails } from '@/components/TaskDetails/TaskDetails';
import { useBlockersByTask } from '@/components/TaskRelations/TaskRelations';
import {
  signedInUserId,
  useActivity,
  useAllTags,
  useAllTaskTags,
  useComments,
  useGithubReleases,
  useLocalRowsReady,
  useProjects,
  useReminders,
  useStatuses,
  useTaskGithubLinks,
  useTaskGithubReleases,
  useTaskRelations,
  useTasks,
} from '@/lib/collections';
import { useCommentReadState } from '@/lib/commentReads';
import { pullRequestsByTask, useShownGithubLinks } from '@/lib/githubLinks';
import { boardReleases } from '@/lib/githubReleases';
import { useLaunchScreenReady } from '@/lib/launchScreen';
import { useDesktop } from '@/lib/media';
import { useAwaitingSync } from '@/lib/syncStatus';
import { BoardAnnouncer } from './BoardAnnouncer';
import { boardRelations, TaskBlockersContext } from './blockers';
import { alignedWrites, taskScreens, taskWrites, useBoardBoundary } from './boundary';
import { commentCountsByTask, TaskCommentsContext } from './comments';
import { DesktopBoard } from './DesktopBoard';
import { DragOverlay } from './DragOverlay';
import { BoardDrawerBridge } from './drawerBridge';
import { TaskPullRequestsContext } from './githubLinks';
import { alignedBoard, isAligned } from './model';
import { PhoneBoard } from './PhoneBoard';
import { TaskRemindersContext } from './reminders';
import { secondaryTagsByTask, updatedAtByTask, workspaceBoardData } from './selection';
import { board, canOpenTask, current } from './state';
import { TaskScreen } from './TaskView';
import { SelectionContentContext, TaskContentContext } from './taskContent';
import { useTaskUrl } from './taskUrl';
import { WorkspaceDesktopBoard } from './WorkspaceDesktopBoard';
import { WorkspacePhoneBoard } from './WorkspacePhoneBoard';

/**
 * The same array while it holds the same rows. The shell filters its projects afresh on each
 * render, and the board re-adapting on each would render the shell again.
 */
function useSameRows<T>(rows: T[]): T[] {
  const last = useRef(rows);
  if (rows.length !== last.current.length || rows.some((row, index) => row !== last.current[index]))
    last.current = rows;
  return last.current;
}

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
  const reminders = useReminders();
  const comments = useComments();
  const commentsRead = useCommentReadState(signedInUserId);
  const commentCounts = useMemo(
    () => commentCountsByTask(comments, signedInUserId, commentsRead.seen, commentsRead.reads),
    [comments, commentsRead.seen, commentsRead.reads],
  );
  const { releases } = useGithubReleases();
  const { bindings } = useTaskGithubReleases();
  const { projects: allProjects } = useProjects();
  const linked = useMemo(
    () => boardRelations(blockers, relations, tasks, allProjects),
    [blockers, relations, tasks, allProjects],
  );
  const selectionContent = useSelectionContent();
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
  const [taskPage, setTaskPage] = useState<{ taskId: string; panel: TaskPanel } | null>(null);
  // Search on a phone stays open while a project chosen from it changes the board's layout.
  const [searchOpen, setSearchOpen] = useState(false);
  const search = useMemo(() => ({ open: searchOpen, onOpen: setSearchOpen }), [searchOpen]);
  if (taskPage && taskPage.taskId !== state.openTaskId) setTaskPage(null);
  // New work is captured through the palette, which asks which project it belongs to.
  useBoardBoundary(shown, writes, awaitingTasks);
  // Whether the board holds this page's data, and whether its tasks have caught up.
  const ready = state.projectId === data.project.id && state.actions !== null && !awaitingTasks;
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
  const rowOf = (id: string | undefined) => tasks.find((row) => row.id === id);
  const projectRow = (projectId: string | undefined) =>
    projects.find((project) => project.id === projectId);
  const openRow = phone ? rowOf(openTask?.id) : undefined;
  const openProject = data.project.members?.find((member) => member.id === openRow?.projectId);
  const taskContent = {
    drawer:
      openRow &&
      openProject &&
      taskDrawerContent({
        task: openRow,
        statuses: statuses.filter((row) => row.projectId === openRow.projectId),
        project: openProject,
        page: taskPage?.panel ?? null,
        onPage: (panel) => setTaskPage(panel && { taskId: openRow.id, panel }),
      }),
    body: (id: string) => {
      const task = rowOf(id);
      const project = projectRow(task?.projectId);
      return (
        task &&
        project && (
          <TaskDetails
            key={id}
            task={task}
            project={project}
            statuses={statuses.filter((row) => row.projectId === project.id)}
            tasks={tasks.filter((row) => row.projectId === project.id)}
            phone={phone}
            drawerPage={taskPage?.taskId === id}
          />
        )
      );
    },
  };
  return (
    <TaskContentContext.Provider value={taskContent}>
      <TaskBlockersContext.Provider value={blockers}>
        <TaskPullRequestsContext.Provider value={pulls}>
          <TaskCommentsContext.Provider value={commentCounts}>
            <TaskRemindersContext.Provider value={reminders}>
              <SelectionContentContext.Provider value={selectionContent}>
                <BoardDrawerBridge>
                  <div className="relative h-full" aria-busy={awaitingTasks}>
                    {!phone && <h1 className="sr-only">All projects</h1>}
                    {graph ? (
                      <DependencyGraph
                        phone={phone}
                        title={title}
                        syncIndicator={<SyncIndicator />}
                      />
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
                </BoardDrawerBridge>
              </SelectionContentContext.Provider>
            </TaskRemindersContext.Provider>
          </TaskCommentsContext.Provider>
        </TaskPullRequestsContext.Provider>
      </TaskBlockersContext.Provider>
    </TaskContentContext.Provider>
  );
}

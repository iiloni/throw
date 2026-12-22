import type {
  Project as ProjectRow,
  Status as StatusRow,
  TaskGithubLink,
  Task as TaskRow,
} from '@throw/shared';
import { type ReactNode, useMemo, useRef, useState } from 'react';
import { useSelectionContent } from '@/components/BulkActions/BulkActions';
import { type TaskPanel, taskDrawerContent } from '@/components/TaskDetails/TaskControls';
import { TaskDetails } from '@/components/TaskDetails/TaskDetails';
import { signedInUserId, useComments, useReminders } from '@/lib/collections';
import { useCommentReadState } from '@/lib/commentReads';
import { type TaskBlocker, TaskBlockersContext } from './blockers';
import { taskScreens } from './boundary';
import { commentCountsByTask, TaskCommentsContext } from './comments';
import { BoardDrawerBridge } from './drawerBridge';
import { TaskPullRequestsContext } from './githubLinks';
import type { BoardData } from './model';
import { TaskRemindersContext } from './reminders';
import { board } from './state';
import {
  SelectionContentContext,
  type TaskContent,
  TaskContentContext,
  type TaskHost,
} from './taskContent';

/**
 * The same array while it holds the same rows. The shell filters its projects afresh on each
 * render, and the board re-adapting on each would render the shell again.
 */
export function useSameRows<T>(rows: T[]): T[] {
  const last = useRef(rows);
  if (rows.length !== last.current.length || rows.some((row, index) => row !== last.current[index]))
    last.current = rows;
  return last.current;
}

/**
 * The open task's content for a board of a workspace's projects (the cross-project board, or
 * Activity's list beside it): the task's pane or screen in its own project, and on a phone its
 * dock and pickers for the shell's drawer.
 */
export function useWorkspaceTaskContent({
  data,
  projects,
  statuses,
  tasks,
  phone,
  host,
}: {
  data: BoardData;
  projects: readonly ProjectRow[];
  statuses: readonly StatusRow[];
  tasks: readonly TaskRow[];
  phone: boolean;
  host?: TaskHost;
}): TaskContent {
  const state = board.use();
  const [taskPage, setTaskPage] = useState<{ taskId: string; panel: TaskPanel } | null>(null);
  if (taskPage && taskPage.taskId !== state.openTaskId) setTaskPage(null);
  const { openTask } = taskScreens(data, state);
  const rowOf = (id: string | undefined) => tasks.find((row) => row.id === id);
  const projectRow = (projectId: string | undefined) =>
    projects.find((project) => project.id === projectId);
  const openRow = phone ? rowOf(openTask?.id) : undefined;
  const openProject = data.project.members?.find((member) => member.id === openRow?.projectId);
  return {
    host,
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
}

/**
 * What a real board's cards and open task read beyond its data: the task's content, blockers,
 * pull requests, comment counts, reminders and the selection's pickers, bridged to the drawer.
 */
export function BoardTaskProviders({
  taskContent,
  blockers,
  pulls,
  children,
}: {
  taskContent: TaskContent;
  blockers: ReadonlyMap<string, readonly TaskBlocker[]>;
  pulls: ReadonlyMap<string, readonly TaskGithubLink[]>;
  children: ReactNode;
}) {
  const reminders = useReminders();
  const comments = useComments();
  const commentsRead = useCommentReadState(signedInUserId);
  const commentCounts = useMemo(
    () => commentCountsByTask(comments, signedInUserId, commentsRead.seen, commentsRead.reads),
    [comments, commentsRead.seen, commentsRead.reads],
  );
  const selectionContent = useSelectionContent();
  return (
    <TaskContentContext.Provider value={taskContent}>
      <TaskBlockersContext.Provider value={blockers}>
        <TaskPullRequestsContext.Provider value={pulls}>
          <TaskCommentsContext.Provider value={commentCounts}>
            <TaskRemindersContext.Provider value={reminders}>
              <SelectionContentContext.Provider value={selectionContent}>
                <BoardDrawerBridge>{children}</BoardDrawerBridge>
              </SelectionContentContext.Provider>
            </TaskRemindersContext.Provider>
          </TaskCommentsContext.Provider>
        </TaskPullRequestsContext.Provider>
      </TaskBlockersContext.Provider>
    </TaskContentContext.Provider>
  );
}

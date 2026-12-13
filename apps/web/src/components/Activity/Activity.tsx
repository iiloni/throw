import type { Project, Status, TaskNotification } from '@throw/shared';
import { BellOff, CheckCheck, SlidersHorizontal } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import { type ReactNode, useContext, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { ShellMenu } from '@/components/AppShell/ShellMenu';
import { useShell } from '@/components/AppShell/shell';
import { taskScreens, taskWrites, useBoardBoundary } from '@/components/Board/boundary';
import {
  BoardUnderPane,
  OpenTaskPane,
  usePaneCover,
  useWidth,
} from '@/components/Board/DesktopBoard';
import type { BoardData } from '@/components/Board/model';
import { dockButton } from '@/components/Board/PhoneBoard';
import { secondaryTagsByTask, workspaceBoardData } from '@/components/Board/selection';
import { board, canOpenTask, update } from '@/components/Board/state';
import { TaskScreen } from '@/components/Board/TaskView';
import { TaskContentContext } from '@/components/Board/taskContent';
import { useTaskSurfaceShown } from '@/components/Board/taskTransition';
import { useTaskUrl } from '@/components/Board/taskUrl';
import {
  BoardTaskProviders,
  useSameRows,
  useWorkspaceTaskContent,
} from '@/components/Board/workspaceTasks';
import { DockFace } from '@/components/Drawer/DockFace';
import type { DrawerPage } from '@/components/Drawer/Drawer';
import { useDrawerSlot } from '@/components/Drawer/DrawerHost';
import { SyncIndicator } from '@/components/SyncIndicator/SyncIndicator';
import { useBlockersByTask } from '@/components/TaskRelations/TaskRelations';
import { Button } from '@/components/ui/button';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { type ActivityFilter, type ActivityItem, useActivityFeed } from '@/lib/activityFeed';
import {
  useAllTags,
  useAllTaskTags,
  useLocalRowsReady,
  useStatuses,
  useTaskGithubLinks,
  useTasks,
} from '@/lib/collections';
import { useNotificationsSupport } from '@/lib/compatibility';
import { pullRequestsByTask, useShownGithubLinks } from '@/lib/githubLinks';
import { haptics } from '@/lib/haptics';
import { useLaunchScreenReady } from '@/lib/launchScreen';
import { useDesktop } from '@/lib/media';
import { springs } from '@/lib/motion';
import { useNotificationSettings } from '@/lib/notificationSettings';
import {
  markAllNotificationsRead,
  unreadIn,
  useVisibleNotifications,
} from '@/lib/notificationsState';
import { useAwaitingSync, useSyncStatus } from '@/lib/syncStatus';
import { cn } from '@/lib/utils';
import {
  ACTIVITY_PANEL,
  ACTORS,
  type ActivityTab,
  ActivityTabs,
  ChipGroup,
  FilterMenu,
  KINDS,
  projectOptions,
} from './ActivityControls';
import { ActivityFeed } from './ActivityFeed';
import { muteProject, UnreadList } from './UnreadList';

export type ActivitySearch = {
  tab?: ActivityTab;
  project?: string;
  actor?: Exclude<ActivityFilter['actor'], 'all'>;
  kind?: Exclude<ActivityFilter['kind'], 'all'>;
  task?: string;
};

/**
 * A workspace's activity (THR-267): what is unread for the reader, one row per task (ADR 0023),
 * and everything that happened, as it happened. It is a board's boundary without the columns:
 * the workspace's tasks open beside the list on a desktop, in the board's own pane, and over it
 * on a phone, so triage never leaves the page, and opening a task reads it as a board does.
 */
export function Activity({
  workspaceId,
  projects: given,
  search,
  onSearch,
}: {
  workspaceId: string;
  projects: Project[];
  search: ActivitySearch;
  /** Changes the tab or filters in the address, in place. */
  onSearch: (change: Partial<ActivitySearch>) => void;
}) {
  const shell = useShell();
  const projects = useSameRows(given);
  const phone = !useDesktop();
  const { statuses, isLoading: loadingStatuses } = useStatuses();
  const { tasks, isLoading: loadingTasks } = useTasks();
  const { tags } = useAllTags();
  const { taskTags } = useAllTaskTags();
  const secondaryTags = useMemo(() => secondaryTagsByTask(taskTags), [taskTags]);
  const blockers = useBlockersByTask();
  const { links: githubLinks } = useTaskGithubLinks();
  const shownGithub = useShownGithubLinks(githubLinks);
  const pulls = useMemo(() => pullRequestsByTask(shownGithub), [shownGithub]);
  // The workspace's tasks as a board holds them, under a board of its own: what is open here
  // is never the workspace board's open task, nor the filters it keeps.
  const data = useMemo(() => {
    const own = workspaceBoardData(workspaceId, projects, statuses, tasks, tags, secondaryTags);
    return { ...own, project: { ...own.project, id: `activity:${workspaceId}` } };
  }, [workspaceId, projects, statuses, tasks, tags, secondaryTags]);
  const awaitingTasks = useAwaitingSync(loadingTasks, data.tasks.length);
  useBoardBoundary(data, taskWrites, awaitingTasks);
  const state = board.use();
  const ready = state.projectId === data.project.id && state.actions !== null && !awaitingTasks;
  useTaskUrl(search.task, ready, !loadingTasks);
  const taskContent = useWorkspaceTaskContent({
    data,
    projects,
    statuses,
    tasks,
    phone,
    host: {
      name: 'Activity',
      showOnBoard: (projectId, taskId) => shell.openTask(projectId, taskId),
    },
  });
  const localReady = useLocalRowsReady('workspaces', 'projects', 'statuses', 'tasks');
  const awaitingStatuses = useAwaitingSync(loadingStatuses, statuses.length);
  useLaunchScreenReady(
    localReady &&
      !awaitingStatuses &&
      state.projectId === data.project.id &&
      state.actions !== null,
  );

  const supported = useNotificationsSupport();
  const tab: ActivityTab = supported ? (search.tab ?? 'unread') : 'all';
  const projectId =
    search.project && projects.some((project) => project.id === search.project)
      ? search.project
      : null;
  const filter: ActivityFilter = {
    projectId,
    actor: search.actor ?? 'all',
    kind: search.kind ?? 'all',
  };
  const open = (taskId: string, from: HTMLElement) => {
    if (!canOpenTask(taskId)) {
      toast('That task is not on this device yet', {
        description: 'It may have been deleted, or it is still syncing.',
      });
      return;
    }
    update({ openTaskId: taskId, taskTrail: [] }, from);
  };
  const rows = useVisibleNotifications();
  const unread = useMemo(
    () => unreadIn(rows, { workspaceId, projectId: projectId ?? undefined }),
    [rows, workspaceId, projectId],
  );
  const settings = useNotificationSettings();
  const { offline } = useSyncStatus();
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const filteredProject = projects.find((project) => project.id === projectId);
  const notificationsReady = useLocalRowsReady('notifications');

  const list =
    tab === 'unread' ? (
      <UnreadList
        rows={rows}
        workspaceId={workspaceId}
        projectId={projectId}
        projects={projects}
        tasks={tasksById}
        mutedProjectIds={settings.mutedProjectIds}
        openTaskId={state.openTaskId}
        loading={!notificationsReady}
        online={!offline}
        onOpen={(row: TaskNotification, from) => open(row.taskId, from)}
        onShowOnBoard={(row) => shell.openTask(row.projectId, row.taskId)}
      />
    ) : (
      <AllTab
        workspaceId={workspaceId}
        filter={filter}
        statuses={statuses}
        openTaskId={state.openTaskId}
        onClearFilters={() => onSearch({ project: undefined, actor: undefined, kind: undefined })}
        onOpen={(item, from) => open(item.task.id, from)}
      />
    );
  const caughtUp = (
    <UnreadActions
      count={unread.length}
      project={filteredProject}
      muted={!!filteredProject && settings.mutedProjectIds.includes(filteredProject.id)}
      online={!offline}
      onMarkAll={() => {
        haptics.success();
        markAllNotificationsRead(workspaceId, projectId ?? undefined);
      }}
    />
  );
  const controls = {
    supported,
    tab,
    unread: unread.length,
    filter,
    projects,
    onTab: (next: ActivityTab) => onSearch({ tab: next === 'unread' ? undefined : next }),
    onFilter: (change: Partial<ActivityFilter>) =>
      onSearch({
        ...('projectId' in change ? { project: change.projectId ?? undefined } : {}),
        ...('actor' in change ? { actor: change.actor === 'all' ? undefined : change.actor } : {}),
        ...('kind' in change ? { kind: change.kind === 'all' ? undefined : change.kind } : {}),
      }),
  };
  // The pane and task screens read the board this page hands the store, a frame after it renders.
  if (state.projectId !== data.project.id || state.actions === null)
    return (
      <p role="status" className="p-6 text-center text-muted-foreground">
        Loading activity…
      </p>
    );
  return (
    <BoardTaskProviders taskContent={taskContent} blockers={blockers} pulls={pulls}>
      <div className="relative h-full" data-activity-page="" data-tab={tab}>
        {phone ? (
          <PhoneActivity controls={controls} actions={tab === 'unread' ? caughtUp : null}>
            {list}
          </PhoneActivity>
        ) : (
          <DesktopActivity controls={controls} actions={tab === 'unread' ? caughtUp : null}>
            {list}
          </DesktopActivity>
        )}
        {phone && <PhoneTaskScreens data={data} />}
      </div>
    </BoardTaskProviders>
  );
}

type Controls = {
  supported: boolean;
  tab: ActivityTab;
  unread: number;
  filter: ActivityFilter;
  projects: readonly Project[];
  onTab: (tab: ActivityTab) => void;
  onFilter: (change: Partial<ActivityFilter>) => void;
};

/** The All tab's feed, built only while it is shown. */
function AllTab({
  workspaceId,
  filter,
  statuses,
  openTaskId,
  onClearFilters,
  onOpen,
}: {
  workspaceId: string;
  filter: ActivityFilter;
  statuses: readonly Status[];
  openTaskId: string | null;
  onClearFilters: () => void;
  onOpen: (item: ActivityItem, from: HTMLElement) => void;
}) {
  const { isLoading, loadMore, ...page } = useActivityFeed(workspaceId, filter);
  // Offline the collections never finish loading, though the device's rows are in: once they
  // are, an empty list is empty unless the server is still on its way.
  const localReady = useLocalRowsReady('projects', 'tasks', 'task_activity', 'comments');
  const awaiting = useAwaitingSync(isLoading, page.items.length);
  return (
    <ActivityFeed
      page={page}
      statuses={statuses}
      filtered={filter.projectId !== null || filter.actor !== 'all' || filter.kind !== 'all'}
      loading={page.items.length === 0 && (!localReady || awaiting)}
      openTaskId={openTaskId}
      onLoadMore={loadMore}
      onClearFilters={onClearFilters}
      onOpen={onOpen}
    />
  );
}

/** The list as the tabs' panel, named for the tab shown; without tabs it is just the list. */
function panelProps({ supported, tab }: Controls) {
  return supported
    ? {
        id: ACTIVITY_PANEL,
        role: 'tabpanel',
        'aria-label': tab === 'unread' ? 'Unread' : 'All',
      }
    : {};
}

/** Catching up the list's scope at once, and muting the project it is narrowed to. */
function UnreadActions({
  count,
  project,
  muted,
  online,
  onMarkAll,
}: {
  count: number;
  project: Project | undefined;
  muted: boolean;
  online: boolean;
  onMarkAll: () => void;
}) {
  if (count === 0 && !project) return null;
  return (
    <div className="flex items-center gap-1.5">
      {project && (
        <Button
          variant="ghost"
          size="sm"
          disabled={!online}
          data-mute-project=""
          onClick={() => muteProject(project, !muted)}
          className="h-10 rounded-lg px-3.5 has-[>svg]:px-3.5 text-muted-foreground"
        >
          <BellOff aria-hidden />
          {muted ? 'Unmute' : 'Mute'}
        </Button>
      )}
      {count > 0 && (
        <Button
          variant="ghost"
          size="sm"
          data-mark-all-read=""
          onClick={onMarkAll}
          className="h-10 rounded-lg px-3.5 has-[>svg]:px-3.5 text-brand-link"
        >
          <CheckCheck aria-hidden />
          Mark all read
        </Button>
      )}
    </div>
  );
}

/**
 * The desktop page: the list under its title and filters, with the open task's pane after it,
 * as a board has. An expanded task covers the list as it covers a board.
 */
function DesktopActivity({
  controls,
  actions,
  children,
}: {
  controls: Controls;
  actions: ReactNode;
  children: ReactNode;
}) {
  const [frame, frameWidth] = useWidth();
  const paneCover = usePaneCover(board.use());
  const { tab, filter, projects } = controls;
  return (
    <div className="flex h-full overflow-hidden">
      <div ref={frame} className="flex min-w-0 flex-1">
        <BoardUnderPane {...paneCover}>
          <div className="flex min-w-0 flex-1 flex-col">
            <header className="shrink-0 px-6 pt-[calc(var(--safe-top)+1.75rem)] pb-3">
              <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <h1 className="min-w-0 flex-1 truncate font-display font-extrabold text-[clamp(1.5rem,3vw,2.25rem)] leading-tight tracking-[-0.03em]">
                    Activity
                  </h1>
                  <SyncIndicator />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {controls.supported && (
                    <ActivityTabs tab={tab} unread={controls.unread} onTab={controls.onTab} />
                  )}
                  <FilterMenu
                    label="Project"
                    value={filter.projectId ?? ''}
                    options={projectOptions(projects)}
                    onChange={(value) => controls.onFilter({ projectId: value || null })}
                  />
                  {tab === 'all' && (
                    <>
                      <FilterMenu
                        label="Actor"
                        value={filter.actor}
                        options={ACTORS}
                        onChange={(actor) => controls.onFilter({ actor })}
                      />
                      <FilterMenu
                        label="Kind"
                        value={filter.kind}
                        options={KINDS}
                        onChange={(kind) => controls.onFilter({ kind })}
                      />
                    </>
                  )}
                  <span className="flex-1" />
                  {actions}
                </div>
              </div>
            </header>
            {/* A mask on the scroller would stop the day headings' glass blurring what passes under it. */}
            <ScrollArea edges={tab !== 'all'} className="min-h-0 flex-1 [--scrollbar-inset:0.5rem]">
              <ScrollAreaViewport>
                <div className="mx-auto w-full max-w-3xl px-3 pb-10" {...panelProps(controls)}>
                  {children}
                </div>
              </ScrollAreaViewport>
              <ScrollBar />
            </ScrollArea>
          </div>
        </BoardUnderPane>
        <OpenTaskPane frameWidth={frameWidth} cover={paneCover.cover} />
      </div>
    </div>
  );
}

/**
 * The phone page: the list under the shell's title, with Unread and All in the dock where a
 * thumb reaches them, and the filters a drawer page over it. An open task's dock takes the
 * dock's place, as it does over a board.
 */
function PhoneActivity({
  controls,
  actions,
  children,
}: {
  controls: Controls;
  actions: ReactNode;
  children: ReactNode;
}) {
  const state = board.use();
  const task = useContext(TaskContentContext)?.drawer;
  const raised = useTaskSurfaceShown();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const covered = state.openTaskId !== null || filtersOpen;
  const { tab, filter, projects } = controls;
  const narrowing =
    (filter.projectId !== null ? 1 : 0) +
    (tab === 'all' ? (filter.actor !== 'all' ? 1 : 0) + (filter.kind !== 'all' ? 1 : 0) : 0);
  const filtersPage: DrawerPage = {
    key: 'activity-filters',
    title: 'Filters',
    fit: true,
    content: (
      // Many projects wrap their chips past a short screen: the page scrolls, as a form's does.
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-contain px-5 pb-[calc(var(--safe-bottom)+1.5rem)]">
        <ChipGroup
          label="Project"
          value={filter.projectId ?? ''}
          options={projectOptions(projects)}
          onChange={(value) => controls.onFilter({ projectId: value || null })}
        />
        {tab === 'all' && (
          <>
            <ChipGroup
              label="Actor"
              value={filter.actor}
              options={ACTORS}
              onChange={(actor) => controls.onFilter({ actor })}
            />
            <ChipGroup
              label="Kind"
              value={filter.kind}
              options={KINDS}
              onChange={(kind) => controls.onFilter({ kind })}
            />
          </>
        )}
      </div>
    ),
  };
  const dock = (
    <div className="flex items-center gap-2">
      {controls.supported ? (
        <ActivityTabs
          tab={tab}
          unread={controls.unread}
          onTab={controls.onTab}
          className="h-[var(--dock-height)] min-w-0 flex-1 rounded-[var(--dock-radius)] [&>button]:rounded-[calc(var(--dock-radius)-0.25rem)] [&_[aria-hidden]]:rounded-[calc(var(--dock-radius)-0.25rem)]"
        />
      ) : (
        <span className="flex h-[var(--dock-height)] min-w-0 flex-1 items-center px-4 font-bold font-display text-lg tracking-[-0.01em]">
          Activity
        </span>
      )}
      <motion.button
        type="button"
        aria-label={narrowing > 0 ? `Filters (${narrowing} active)` : 'Filters'}
        onClick={() => {
          haptics.toggle();
          setFiltersOpen(true);
        }}
        whileTap={{ scale: 0.88 }}
        transition={springs.snappy}
        className={cn(dockButton, 'bg-foreground/[0.06] text-foreground')}
      >
        <SlidersHorizontal aria-hidden className="size-6" />
        {narrowing > 0 && (
          <span
            aria-hidden
            className="absolute top-2 right-2 flex size-4 items-center justify-center rounded-full bg-brand font-semibold text-[0.625rem] text-brand-foreground"
          >
            {narrowing}
          </span>
        )}
      </motion.button>
    </div>
  );
  useDrawerSlot({
    label: task ? 'Task drawer' : 'Activity drawer',
    face: 'activity',
    origin: 'activity',
    dock: (
      <AnimatePresence initial={false}>
        <DockFace key={task ? 'task' : 'activity'}>{task ? task.dock : dock}</DockFace>
      </AnimatePresence>
    ),
    gesturesDisabled: !!task && !task.page,
    page: task ? task.page : filtersOpen ? filtersPage : null,
    onClosePage: task ? task.closePage : () => setFiltersOpen(false),
    raised: !!task || raised,
  });
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <header className="shrink-0 pt-[var(--safe-top)]" inert={covered}>
        <div className="flex h-14 items-center gap-2 pr-3 pl-5">
          <h1 aria-label="Activity" className="min-w-0">
            <ShellMenu phone />
          </h1>
          <span className="flex-1" />
        </div>
        <div className="px-5 text-muted-foreground empty:hidden">
          <SyncIndicator />
        </div>
        {actions && <div className="flex justify-end px-3 pt-1 empty:hidden">{actions}</div>}
      </header>
      <ScrollArea
        edges={tab !== 'all'}
        className="min-h-0 flex-1 [--scrollbar-inset:0.5rem]"
        data-board-cover=""
        inert={covered}
      >
        <ScrollAreaViewport>
          <div className="px-2 pt-1 pb-[var(--dock-space)]" {...panelProps(controls)}>
            {children}
          </div>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollArea>
    </div>
  );
}

/** The open task over the list, and the trail it was opened along, as a phone board has them. */
function PhoneTaskScreens({ data }: { data: BoardData }) {
  const { openTask, screens } = taskScreens(data, board.use());
  return (
    <AnimatePresence>
      {screens.map((task) => (
        <TaskScreen key={task.id} task={task} covered={task !== openTask} />
      ))}
    </AnimatePresence>
  );
}

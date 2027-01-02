import { Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import {
  Bell,
  Columns3,
  MoreHorizontal,
  Network,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Search,
  Settings,
  Webhook,
  WebhookOff,
} from 'lucide-react';
import { AnimatePresence, type MotionStyle, motion, Reorder, useReducedMotion } from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import {
  type HTMLAttributes,
  type ReactElement,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { z } from 'zod';
import { AccountSwitcher } from '@/components/AccountSwitcher/AccountSwitcher';
import { SignOutAccountHost } from '@/components/AccountSwitcher/SignOutAccountHost';
import { ActivitySidebar } from '@/components/Activity/ActivitySidebar';
import {
  ACTIVITY_SIDEBAR_MIN,
  activitySidebarOpen,
  closeActivitySidebar,
  toggleActivitySidebar,
} from '@/components/Activity/sidebarState';
import { unreadLabel } from '@/components/Activity/summary';
import { useWorkspaceUnread } from '@/components/Activity/useWorkspaceUnread';
import {
  ProjectContextMenu,
  ProjectDropdownItems,
  projectBoardPath,
} from '@/components/AppShell/ProjectMenu';
import { ProjectSwitcher } from '@/components/AppShell/ProjectSwitcher';
import { QuietModeHoverCard } from '@/components/AppShell/QuietModeHoverCard';
import { RailReorderItem } from '@/components/AppShell/RailReorder';
import { SettingsContextMenu } from '@/components/AppShell/SettingsMenu';
import { ShellMenu } from '@/components/AppShell/ShellMenu';
import { useSwitcherPull } from '@/components/AppShell/SwitcherPull';
import {
  navigationSchema,
  type ProjectView,
  ShellContext,
  type ShellState,
  viewSchema,
} from '@/components/AppShell/shell';
import { useShareCapture } from '@/components/AppShell/useShareCapture';
import { AppUpdatePrompt } from '@/components/AppUpdatePrompt/AppUpdatePrompt';
import {
  activeFilterCount,
  board,
  closeSearch,
  collapseSearch,
  focusSearch,
  narrowed,
  openSearch,
  update,
} from '@/components/Board/state';
import { searchSidebarOpen } from '@/components/BoardSearch/BoardSearch';
import { BrandLockup } from '@/components/BrandLockup/BrandLockup';
import { CommandPalette, type PaletteMode } from '@/components/CommandPalette/CommandPalette';
import { DrawerHost } from '@/components/Drawer/DrawerHost';
import { Hint } from '@/components/Hint/Hint';
import { ShortcutsHelp } from '@/components/KeyboardShortcuts/ShortcutsHelp';
import { NewTagHost } from '@/components/NewTag/NewTagHost';
import { PageHeader } from '@/components/PageHeader/PageHeader';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { SettingsHub } from '@/components/SettingsLayout/SettingsHub';
import { type ShellForm, ShellForms } from '@/components/ShellForms/ShellForms';
import { RailSyncNotice } from '@/components/SyncIndicator/RailSyncNotice';
import { SyncingAnnouncement, SyncingPill } from '@/components/SyncIndicator/SyncingPill';
import { UpdateDot } from '@/components/UpdateDot/UpdateDot';
import { ScrollBox } from '@/components/ui/scroll-area';
import { WebUpdatePrompt } from '@/components/WebUpdatePrompt/WebUpdatePrompt';
import { getSignedInUser, pagePath } from '@/lib/auth';
import { useProjects, useWorkspaces } from '@/lib/collections';
import { dismissShare } from '@/lib/incomingShares';
import { useDesktop, useMedia } from '@/lib/media';
import { springs } from '@/lib/motion';
import { RAIL_OPEN, RAIL_SHUT, useNavRail } from '@/lib/navRail';
import { moveProject, projectsIn } from '@/lib/projects';
import { useRailShort } from '@/lib/railShort';
import { useHeldOrder } from '@/lib/reorder';
import { pageBounceY } from '@/lib/scrollBounce';
import type { ShareDraft } from '@/lib/shareDraft';
import { type ShortcutId, useShortcut } from '@/lib/shortcuts';
import { usePersistentState } from '@/lib/storage';
import { useAwaitingSync, useSyncStatus } from '@/lib/syncStatus';
import { UPDATE_READY_DESCRIPTION, useUpdateReady } from '@/lib/updateReady';
import { watchUpdates } from '@/lib/updates';
import { holdUpdateReload } from '@/lib/useUpdateReloadBlocked';
import { cn } from '@/lib/utils';
import {
  QUIET_MODE_DESCRIPTION,
  quietModeHint,
  useHasQuietMode,
  useWebhookQuietMode,
} from '@/lib/webhookQuietMode';
import { deleteWorkspace, workspacesInOrder } from '@/lib/workspaces';

/** A rail button among the accounts in their menu: in their color, its icon under their avatars. */
const MENU_ROW = 'pl-1.5 font-medium text-foreground';
const railSchema = z.boolean().nullable();
const paramsSchema = z.object({
  workspaceId: z.string().optional(),
  projectId: z.string().optional(),
});

export function AppShell() {
  const navigate = useNavigate();
  useEffect(watchUpdates, []);
  const rawParams = useRouterState({ select: (state) => state.matches.at(-1)?.params });
  // From the rendered match, as the params are: the location moves first while a navigation
  // loads, and reading it would swap the shell's layout before its page.
  const routeId = useRouterState({ select: (state) => state.matches.at(-1)?.routeId });
  const params = paramsSchema.parse(rawParams ?? {});
  // The view too: the board and its dependency graph cross-fade, and a view read from the
  // location would swap them before the transition captures the page it leaves.
  const routeSearch = useRouterState({ select: (state) => state.matches.at(-1)?.search });
  const navigating = useRouterState({ select: (state) => state.isLoading });
  const { workspaces: allWorkspaces, isLoading: loadingWorkspaces } = useWorkspaces();
  const { projects: allProjects, isLoading: loadingProjects } = useProjects();
  const userId = getSignedInUser()?.id ?? 'unknown';
  const [remembered, remember] = usePersistentState(
    `throw-navigation-${userId}`,
    navigationSchema,
    { workspaceId: null, projects: {} },
  );
  const [railChoice, setRailChoice] = usePersistentState('throw-rail-expanded', railSchema, null);
  const wide = useMedia('(min-width: 1200px)');
  const desktop = useDesktop();
  const expanded = railChoice ?? wide;
  const reduced = useReducedMotion();
  const railRef = useRef<HTMLElement>(null);
  const rail = useNavRail(railRef, expanded, reduced ?? false);
  const [palette, setPalette] = useState<{
    mode: PaletteMode;
    seed: string;
    share?: ShareDraft;
  } | null>(null);
  function closePalette() {
    // Closed without saving, which is what cancels a share. One that was saved is past that.
    if (palette?.share) dismissShare(palette.share.id);
    setPalette(null);
  }
  const [pendingTask, setPendingTask] = useState<{
    projectId: string;
    taskId: string;
    created?: boolean;
  } | null>(null);
  const [form, setForm] = useState<ShellForm | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const closeSwitcher = useCallback(() => setSwitcherOpen(false), []);
  const openSwitcher = useCallback(() => setSwitcherOpen(true), []);
  const mainRef = useRef<HTMLElement>(null);
  const formOpen = form !== null;
  useEffect(() => (formOpen ? holdUpdateReload() : undefined), [formOpen]);
  const workspaces = workspacesInOrder(allWorkspaces);
  const preferredWorkspace = workspaces.find((item) => item.id === remembered.workspaceId);
  const workspace = params.workspaceId
    ? workspaces.find((item) => item.id === params.workspaceId)
    : (preferredWorkspace ?? (remembered.workspaceId ? undefined : workspaces[0]));
  const projects = workspace ? projectsIn(allProjects, workspace.id) : [];
  const project = projects.find((item) => item.id === params.projectId);
  // The rail's rows, dragged into a new order with a mouse (THR-28).
  const railProjects = useHeldOrder(projects, moveProject);
  const railList = useRef<HTMLDivElement>(null);
  // A workspace being deleted, which must not be remembered again while its row is going.
  const deleting = useRef<string | null>(null);
  const preferredProjectId = params.projectId ?? remembered.projects[workspace?.id ?? ''];
  const awaitingWorkspaces = useAwaitingSync(loadingWorkspaces, workspace ? 1 : 0);
  const awaitingProjects = useAwaitingSync(
    loadingProjects,
    preferredProjectId
      ? Number(projects.some((item) => item.id === preferredProjectId))
      : allProjects.length,
  );
  const view = viewSchema
    .catch('board')
    .parse((routeSearch as { view?: unknown } | undefined)?.view);
  const crossBoard = routeId === '/_app/w/$workspaceId/board';
  const activity = routeId === '/_app/w/$workspaceId/activity';
  const projectBoard = !!project && routeId === '/_app/w/$workspaceId/p/$projectId';
  // Both boards fill the window under their own header and dock.
  const fullBoard = projectBoard || (crossBoard && !!workspace && projects.length > 0);
  // So does Activity, whose list keeps its open task beside it as a board does.
  const fullPage = fullBoard || (activity && !!workspace);
  const unread = useWorkspaceUnread(workspace?.id);
  // Where the page beside the rail has room for it and a board, the rail's Activity opens as a
  // sidebar out of the rail (THR-280); narrower, on a phone and on Activity itself, the page.
  const activityFits = useMedia(
    `(min-width: ${ACTIVITY_SIDEBAR_MIN + (expanded ? RAIL_OPEN : RAIL_SHUT)}px)`,
  );
  const activityDocks = desktop && !!workspace && activityFits && !activity;
  const activityWanted = activitySidebarOpen.use();
  const activityOpen = activityDocks && activityWanted;
  useEffect(() => {
    if (activityWanted && !activityDocks) closeActivitySidebar();
  }, [activityWanted, activityDocks]);
  const openPalette = useCallback(
    (mode: PaletteMode = 'search', seed = '') => setPalette({ mode, seed }),
    [],
  );
  // A pull from the top of a phone board (or Activity) opens the switcher, as the title does.
  useSwitcherPull(
    mainRef,
    !desktop && fullPage && !navigating && !switcherOpen && !form && !palette,
    openSwitcher,
  );
  // A desktop switches from the rail; a phone that grows into one puts its switcher away.
  useEffect(() => {
    if (desktop) setSwitcherOpen(false);
  }, [desktop]);
  // On a desktop board, search is the bar over the live board; elsewhere it is the palette,
  // as it is while a board is on its way out and its page's code still loading.
  const boardSearch = desktop && fullBoard && !navigating;
  const search = useCallback(() => {
    if (boardSearch) openSearch();
    else setPalette({ mode: 'search', seed: '' });
  }, [boardSearch]);
  // Clicking Search in the rail toggles desktop board search (docked sidebar or floating bar)
  // without clearing active query, filters, or sort.
  const toggleRailSearch = useCallback(() => {
    if (!boardSearch) return setPalette({ mode: 'search', seed: '' });
    if (board.get().searching) collapseSearch();
    else openSearch();
  }, [boardSearch]);
  const boardState = board.use();
  // Search and the Activity sidebar take turns beside the rail: opening search shuts Activity,
  // as opening Activity folds search away (`openActivitySidebar`).
  const searching = boardState.searching;
  // Before paint, so the two never stand side by side for a frame: search takes the column as
  // Activity leaves it, and only the content changes.
  useLayoutEffect(() => {
    if (searching) closeActivitySidebar('search');
  }, [searching]);
  const dockedSearch = searchSidebarOpen.use();
  const sidebarConnected = boardSearch && boardState.searching && dockedSearch;
  const searchActive = boardSearch && boardState.searching;
  const searchFilterCount = boardSearch ? activeFilterCount(boardState) : 0;
  const searchFiltered = searchFilterCount > 0;
  const updateReady = useUpdateReady();
  const quietMode = useWebhookQuietMode(workspace?.id);
  const { offline } = useSyncStatus();
  const { short, settled } = useRailShort(railRef, desktop, {
    projects: projects.length,
    // Without a connection the device's own rows are all there is to wait for.
    caughtUp: (!loadingWorkspaces && !loadingProjects) || offline,
    quiet: useHasQuietMode(workspace?.id),
  });
  const foldAtOnce = reduced || !settled;
  const searchHint = searchFiltered
    ? `Search (${searchFilterCount} ${searchFilterCount === 1 ? 'active filter' : 'active filters'})`
    : undefined;
  const isAppSettings = routeId?.startsWith('/_app/settings') ?? false;
  const isProjectSettings =
    routeId === '/_app/w/$workspaceId/p/$projectId_/settings' ||
    routeId === '/_app/w/$workspaceId/p/$projectId_/trash';
  const isWorkspaceSettings =
    routeId === '/_app/w/$workspaceId/settings' ||
    routeId === '/_app/w/$workspaceId/agents' ||
    routeId === '/_app/w/$workspaceId/github';
  const settings = isAppSettings || isProjectSettings || isWorkspaceSettings;
  const inSettingsHub =
    isAppSettings || (isProjectSettings && !!project) || (isWorkspaceSettings && !!workspace);
  const hubProject =
    project ??
    projects.find((item) => item.id === remembered.projects[workspace?.id ?? '']) ??
    projects[0];

  useEffect(() => {
    if (navigating || !workspace || !params.workspaceId || workspace.id === deleting.current)
      return;
    if (
      remembered.workspaceId === workspace.id &&
      (!project || remembered.projects[workspace.id] === project.id)
    )
      return;
    remember({
      workspaceId: workspace.id,
      projects: project
        ? { ...remembered.projects, [workspace.id]: project.id }
        : remembered.projects,
    });
  }, [navigating, workspace, project, params.workspaceId, remembered, remember]);

  // The graph is a way of looking at any board: moving between boards keeps it.
  const boardView = view === 'graph' ? 'graph' : 'board';
  function selectProject(
    workspaceId: string,
    projectId: string,
    nextView: ProjectView = boardView,
    replace = false,
    viewTransition?: false,
  ) {
    remember({ workspaceId, projects: { ...remembered.projects, [workspaceId]: projectId } });
    void navigate({
      to: '/w/$workspaceId/p/$projectId',
      params: { workspaceId, projectId },
      search: { view: nextView },
      replace,
      viewTransition,
    });
  }
  function selectWorkspace(id: string, leaving?: string) {
    // Straight to the board the workspace would open, so the switch is one cross-fade rather
    // than a fade to its loading page and another to the board.
    const inWorkspace = projectsIn(allProjects, id).filter((item) => item.id !== leaving);
    const next = inWorkspace.find((item) => item.id === remembered.projects[id]) ?? inWorkspace[0];
    if (next) return selectProject(id, next.id);
    remember({ ...remembered, workspaceId: id });
    void navigate({ to: '/w/$workspaceId', params: { workspaceId: id } });
  }
  function goBoard() {
    if (workspace)
      void navigate({
        to: '/w/$workspaceId/board',
        params: { workspaceId: workspace.id },
        search: { view: boardView },
      });
  }
  function goActivity() {
    if (workspace)
      void navigate({ to: '/w/$workspaceId/activity', params: { workspaceId: workspace.id } });
  }
  function showView(next: 'board' | 'graph') {
    if (!workspace || next === boardView) return;
    if (crossBoard)
      void navigate({
        to: '/w/$workspaceId/board',
        params: { workspaceId: workspace.id },
        search: (prev) => ({ ...prev, view: next }),
        replace: true,
      });
    else if (project)
      void navigate({
        to: '/w/$workspaceId/p/$projectId',
        params: { workspaceId: workspace.id, projectId: project.id },
        search: (prev) => ({ ...prev, view: next }),
        replace: true,
      });
  }
  useShortcut('search', () => {
    if (!workspace || form) return;
    if (palette) return closePalette();
    if (document.querySelector('[role="dialog"]')) return;
    if (!boardSearch) return setPalette({ mode: 'search', seed: '' });
    // Search on a board: open it, or take the caret back to it; from inside its field,
    // collapse it without clearing active filters.
    const state = board.get();
    const input = document.querySelector('[data-board-search-input]');
    if (!state.searching) openSearch();
    else if (document.activeElement === input) {
      collapseSearch();
      document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
    } else focusSearch();
  });
  // Quick capture: the palette's, which takes the board's project when there is one.
  useShortcut('newTask', () => {
    if (!workspace || projects.length === 0 || form || palette) return false;
    setPalette({ mode: 'capture', seed: '' });
  });
  // Over a search left open, which holds nothing, but never over something being written.
  useShareCapture({
    ready:
      !navigating &&
      !awaitingWorkspaces &&
      (!workspace || (!awaitingProjects && routeId !== '/_app/')),
    hasProjects: projects.length > 0,
    isBusy: form !== null || palette?.mode === 'capture',
    open: (share) => setPalette({ mode: 'capture', seed: '', share }),
  });
  useShortcut('toggleRail', () => setRailChoice(!expanded), desktop);
  // Search, filters and sort belong to the board on screen and clear when navigating away.
  useEffect(() => {
    if (!fullBoard && !navigating && (board.get().searching || narrowed(board.get())))
      closeSearch();
  }, [fullBoard, navigating]);
  useEffect(() => {
    const here = crossBoard ? `workspace:${workspace?.id}` : pendingTask?.projectId;
    if (!pendingTask || boardState.projectId !== here || !boardState.actions) return;
    if (
      !boardState.boards.some(
        (data) =>
          data.tasks.some((task) => task.id === pendingTask.taskId) ||
          data.hiddenTasks?.some((task) => task.id === pendingTask.taskId),
      )
    )
      return;
    update({
      openTaskId: pendingTask.taskId,
      ...(pendingTask.created ? { backlogFilter: null } : {}),
    });
    setPendingTask(null);
  }, [pendingTask, boardState, crossBoard, workspace?.id]);
  // Old shell links still open the palette without replacing the board with a search page.
  useEffect(() => {
    if (view !== 'search' || !workspace) return;
    search();
    if (project)
      void navigate({
        to: '/w/$workspaceId/p/$projectId',
        params: { workspaceId: workspace.id, projectId: project.id },
        search: { view: 'board' },
        replace: true,
      });
    else
      void navigate({
        to: '/w/$workspaceId/board',
        params: { workspaceId: workspace.id },
        search: { view: 'board' },
        replace: true,
      });
  }, [view, workspace, project, navigate, search]);
  const context: ShellState = {
    workspaces,
    workspace,
    projects,
    project,
    awaitingWorkspaces,
    awaitingProjects,
    remembered,
    view,
    crossBoard,
    activity,
    board: fullBoard,
    settings,
    railShort: desktop && short,
    selectProject,
    selectWorkspace,
    openForm: setForm,
    switcher: desktop ? null : { open: switcherOpen, show: openSwitcher },
    goBoard,
    goActivity,
    showView,
    openPalette,
    search,
    openTask: (projectId, taskId, created) => {
      if (!workspace) return;
      setPendingTask({ projectId, taskId, created });
      // The cross-project board opens any of its projects' tasks in place. While a navigation
      // loads, the board still on screen is leaving, so the task goes to its own board.
      const inPlace = !navigating && (crossBoard || (project?.id === projectId && projectBoard));
      // The task's own opening is the motion here; a cross-fade would run under it.
      if (!inPlace) selectProject(workspace.id, projectId, boardView, false, false);
    },
    goProjectSettings: (project, section) => {
      void navigate({
        to: '/w/$workspaceId/p/$projectId/settings',
        params: { workspaceId: project.workspaceId, projectId: project.id },
        search: section && section !== 'general' ? { section } : {},
      });
    },
    goWorkspaceSettings: () => {
      if (workspace)
        void navigate({ to: '/w/$workspaceId/settings', params: { workspaceId: workspace.id } });
    },
    goTrash: (project) => {
      if (project)
        void navigate({
          to: '/w/$workspaceId/p/$projectId/trash',
          params: { workspaceId: project.workspaceId, projectId: project.id },
        });
      else if (workspace)
        void navigate({ to: '/w/$workspaceId/trash', params: { workspaceId: workspace.id } });
    },
    goSettings: () => {
      void navigate({ to: '/settings' });
    },
    deleteWorkspace: (id) => {
      const index = workspaces.findIndex((item) => item.id === id);
      const next = workspaces[index + 1] ?? workspaces[index - 1];
      const { [id]: _gone, ...kept } = remembered.projects;
      // Gone before the page changes, so `/` cannot send the user back to it.
      deleting.current = id;
      deleteWorkspace(id);
      const inNext = next ? projectsIn(allProjects, next.id) : [];
      const landing = inNext.find((item) => item.id === kept[next?.id ?? '']) ?? inNext[0];
      remember({
        workspaceId: next?.id ?? null,
        projects: next && landing ? { ...kept, [next.id]: landing.id } : kept,
      });
      // Replaced, so Back does not return to the settings of a workspace that is gone.
      if (!next) void navigate({ to: '/', replace: true });
      else if (landing)
        void navigate({
          to: '/w/$workspaceId/p/$projectId',
          params: { workspaceId: next.id, projectId: landing.id },
          search: { view: 'board' },
          replace: true,
        });
      else
        void navigate({ to: '/w/$workspaceId', params: { workspaceId: next.id }, replace: true });
    },
  };

  // The rail's least used buttons, which a short rail draws in the account's menu instead; `close`
  // closes that.
  const graphButton = (open: boolean, close?: () => void) => (
    <RailButton
      className={close && MENU_ROW}
      label="Dependency graph"
      expanded={open}
      pressed={view === 'graph'}
      active={view === 'graph'}
      onClick={() => {
        close?.();
        showView(view === 'graph' ? 'board' : 'graph');
      }}
    >
      <Network aria-hidden className="size-5" />
    </RailButton>
  );
  const quietModeButton = (open: boolean, close?: () => void) =>
    quietMode && (
      <QuietModeHoverCard workspaceId={workspace?.id} mode={quietMode}>
        <RailButton
          className={close && MENU_ROW}
          label="Quiet mode"
          hintLabel={quietModeHint(quietMode.quiet, quietMode.usable)}
          // While on, the preview of what waits stands in for the hint.
          hint={!quietMode.quiet}
          expanded={open}
          disabled={!quietMode.usable}
          pressed={quietMode.quiet}
          active={quietMode.quiet}
          tint={quietMode.quiet ? 'amber' : undefined}
          badge={
            quietMode.quiet ? (
              <span className="mr-1.5 ml-auto shrink-0 font-medium text-tint-accent text-xs">
                On
              </span>
            ) : undefined
          }
          onClick={quietMode.toggle}
        >
          {quietMode.quiet ? (
            <WebhookOff aria-hidden className="size-5 text-tint-accent" />
          ) : (
            <Webhook aria-hidden className="size-5" />
          )}
        </RailButton>
      </QuietModeHoverCard>
    );
  const settingsButton = (open: boolean, close?: () => void) => (
    <SettingsContextMenu onLeave={close}>
      <RailButton
        className={close && MENU_ROW}
        label="Settings"
        href="/settings"
        expanded={open}
        active={settings}
        aria-description={updateReady ? UPDATE_READY_DESCRIPTION : undefined}
        badge={<UpdateDot className="mr-1.5 ml-auto" />}
        onClick={() => {
          close?.();
          context.goSettings();
        }}
      >
        <span className="relative flex items-center justify-center">
          <Settings aria-hidden className="size-5" />
          <UpdateDot className="rail-shut absolute -top-0.5 -right-0.5" />
        </span>
      </RailButton>
    </SettingsContextMenu>
  );

  return (
    <ShellContext.Provider value={context}>
      <a
        href="#main-content"
        className="sr-only fixed top-2 left-2 z-[80] rounded-xl bg-popover p-3 focus:not-sr-only"
      >
        Skip to content
      </a>
      {/* The phone's one drawer, which every screen shows its dock and pages in (ADR 0009). */}
      <DrawerHost enabled={!desktop}>
        <div className="flex min-h-dvh">
          {desktop && (
            <motion.aside
              ref={railRef}
              aria-label="Navigation rail"
              data-rail=""
              data-expanded={expanded}
              data-short={short ? '' : undefined}
              style={
                {
                  width: rail.width,
                  '--rail-open': rail.open,
                  '--rail-slack': rail.slack,
                } as MotionStyle
              }
              className="glass sticky top-0 flex h-dvh shrink-0 flex-col overflow-visible border-y-0! border-l-0! pt-[calc(var(--safe-top)+0.75rem)] pb-[calc(var(--safe-bottom)+0.75rem)] pl-[var(--safe-left)]"
            >
              {/*
              Inset so the mark sits on the rail's icon column. The lockup is laid out for the
              open rail and fades over the mark as the rail shuts, so neither changes its
              artwork or size on the way: the mark stands where the lockup's own icon does.
            */}
              <RailFold show={!short} atOnce={foldAtOnce}>
                <div className="relative mb-2 overflow-hidden pr-3 pl-[1.125rem]">
                  <div className="absolute top-0 left-[1.125rem]">
                    <BrandLockup
                      orientation="horizontal"
                      iconSize={32}
                      mark
                      decorative={expanded}
                    />
                  </div>
                  <div className="rail-span rail-label relative">
                    <BrandLockup orientation="horizontal" iconSize={32} decorative={!expanded} />
                  </div>
                </div>
              </RailFold>
              <div className="overflow-hidden px-3">
                <ShellMenu expanded={expanded} branded={short} />
              </div>
              {/*
                The workspace's own places stand above its projects and never scroll with them,
                so Activity and All projects stay in reach however many projects there are.
              */}
              {workspace && (
                <nav aria-label="Workspace" className="mt-3 flex flex-col gap-0.5">
                  <div className={cn('pl-3', sidebarConnected ? 'relative z-20 pr-0' : 'pr-3')}>
                    <RailButton
                      label="Search"
                      hintLabel={searchHint}
                      shortcut="search"
                      expanded={expanded}
                      expandedControl={boardSearch ? searchActive : undefined}
                      connected={sidebarConnected}
                      active={searchActive && !sidebarConnected}
                      className={cn(
                        !searchActive &&
                          searchFiltered &&
                          'bg-accent/60 font-medium text-brand-link hover:bg-accent',
                      )}
                      badge={
                        searchFiltered ? (
                          <span
                            aria-hidden
                            data-search-filter-badge=""
                            className="ml-auto flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-brand px-1.5 font-semibold text-[0.6875rem] text-brand-foreground tabular-nums"
                          >
                            {searchFilterCount}
                          </span>
                        ) : undefined
                      }
                      onClick={toggleRailSearch}
                    >
                      <span className="relative flex items-center justify-center">
                        <Search className="size-5" aria-hidden />
                        {searchFiltered && (
                          <span
                            aria-hidden
                            data-search-filter-dot=""
                            className="rail-shut absolute -top-0.5 -right-0.5 size-2 rounded-full bg-brand"
                          />
                        )}
                      </span>
                    </RailButton>
                  </div>
                  <div className={cn('pl-3', activityOpen ? 'relative z-20 pr-0' : 'pr-3')}>
                    <RailButton
                      label="Activity"
                      // A toggle where it opens the sidebar; a link to the page where it cannot.
                      href={activityDocks ? undefined : `/w/${workspace.id}/activity`}
                      expanded={expanded}
                      active={activity}
                      expandedControl={activityDocks ? activityOpen : undefined}
                      connected={activityOpen}
                      aria-controls={activityOpen ? 'activity-sidebar' : undefined}
                      aria-description={unread > 0 ? unreadLabel(unread) : undefined}
                      data-rail-activity=""
                      badge={
                        unread > 0 ? (
                          <span
                            data-unread-count=""
                            className="mr-1.5 ml-auto flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-brand px-1.5 font-semibold text-[0.6875rem] text-brand-foreground tabular-nums"
                          >
                            {unread > 99 ? '99+' : unread}
                          </span>
                        ) : undefined
                      }
                      onClick={activityDocks ? toggleActivitySidebar : goActivity}
                    >
                      <span className="relative flex items-center justify-center">
                        <Bell aria-hidden className="size-5" />
                        {unread > 0 && (
                          <span
                            aria-hidden
                            data-unread-dot=""
                            className="rail-shut absolute -top-0.5 -right-0.5 size-2 rounded-full bg-brand"
                          />
                        )}
                      </span>
                    </RailButton>
                  </div>
                  <div className="flex flex-col gap-0.5 px-3">
                    <RailButton
                      label="All projects"
                      href={`/w/${workspace.id}/board`}
                      expanded={expanded}
                      active={crossBoard}
                      onClick={goBoard}
                    >
                      <Columns3 aria-hidden className="size-5" />
                    </RailButton>
                    {/*
                      Last, so the places above it keep their rows as boards come and go. It
                      folds in and out, so the projects below glide rather than jump; the rail's
                      live copy carries the fold through a page's view transition.
                    */}
                    <RailFold
                      show={fullBoard && !short}
                      gap={2}
                      atOnce={foldAtOnce}
                      data-rail-graph=""
                    >
                      {graphButton(expanded)}
                    </RailFold>
                  </div>
                </nav>
              )}
              {workspace && <RailHeading label="Projects" />}
              <ScrollBox edges className="flex-1 [--scrollbar-inset:0.5rem]">
                <nav aria-label="Projects" className="flex flex-col gap-1 px-3 pb-1">
                  <Reorder.Group
                    ref={railList}
                    as="div"
                    axis="y"
                    values={railProjects.rows}
                    onReorder={railProjects.reorder}
                    className="flex flex-col gap-1"
                  >
                    {railProjects.rows.map((item) => (
                      <ProjectContextMenu key={item.id} project={item}>
                        <RailReorderItem
                          value={item}
                          enabled={railProjects.rows.length > 1}
                          within={railList}
                          onDrop={() => railProjects.drop(item.id)}
                          data-rail-project={item.id}
                          className="group/project shrink-0 rounded-2xl data-[state=open]:bg-accent/60"
                          // A link pressed and moved would start the browser's drag of its address.
                          onDragStartCapture={(event) => event.preventDefault()}
                        >
                          <RailButton
                            label={item.name}
                            href={projectBoardPath(item)}
                            expanded={expanded}
                            active={projectBoard && project?.id === item.id}
                            tint={item.color}
                            menuRoom
                            tall={!short}
                            className={short ? 'rounded-[0.875rem]' : undefined}
                            onClick={() => selectProject(item.workspaceId, item.id)}
                          >
                            {/* An app icon fills more of the row than a line icon: at 28 px
                                it stands 10 px inside the 48 px row's top and bottom, so its
                                6 px corners sit concentric with the open row's 16 px ones. */}
                            <ProjectIcon
                              name={item.icon}
                              className="size-5 text-tint-accent"
                              customClassName="size-7"
                            />
                          </RailButton>
                          {/* Kept as the rail shuts, fading with the labels; out of reach once it has. */}
                          <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                              <button
                                type="button"
                                aria-label={`Project menu for ${item.name}`}
                                inert={!expanded}
                                aria-hidden={!expanded || undefined}
                                tabIndex={expanded ? undefined : -1}
                                className={cn(
                                  'rail-label absolute right-1 flex size-8 items-center justify-center rounded-full bg-background/80 text-muted-foreground outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring',
                                  short ? 'top-1.5' : 'top-2',
                                  !expanded && 'pointer-events-none',
                                )}
                              >
                                <MoreHorizontal aria-hidden className="size-4" />
                              </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                              <DropdownMenu.Content
                                align="start"
                                side="right"
                                sideOffset={8}
                                collisionPadding={12}
                                className="shell-menu glass-thick z-40 min-w-52 rounded-2xl p-2"
                              >
                                <ProjectDropdownItems project={item} />
                              </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                          </DropdownMenu.Root>
                        </RailReorderItem>
                      </ProjectContextMenu>
                    ))}
                  </Reorder.Group>
                  {workspace && (
                    <RailButton
                      label="New project"
                      expanded={expanded}
                      tall={!short}
                      onClick={() => setForm({ kind: 'new-project', workspace })}
                    >
                      <Plus aria-hidden className="size-5" />
                    </RailButton>
                  )}
                </nav>
              </ScrollBox>
              {/*
                The rail's foot: what the device and its account are doing, then the way to
                settings, the account and the rail's own width, under a hairline of their own.
              */}
              <div className="relative">
                {/* Over the end of the projects, on the icon column in the shut rail. */}
                <SyncingPill
                  compact={!expanded}
                  className={cn(
                    'bottom-full z-10 -mb-1 bg-secondary',
                    expanded ? 'left-4' : 'left-[1.6875rem]',
                  )}
                />
              </div>
              <div className="mx-3 mt-2 flex flex-col gap-0.5 overflow-hidden border-t pt-2">
                {fullBoard && <RailSyncNotice expanded={expanded} />}
                <RailFold show={!!quietMode && !short} gap={2} atOnce={foldAtOnce}>
                  {quietModeButton(expanded)}
                </RailFold>
                <RailFold show={!short} gap={2} atOnce={foldAtOnce}>
                  {settingsButton(expanded)}
                </RailFold>
                <AccountSwitcher
                  expanded={expanded}
                  {...(short && {
                    active: settings,
                    marks: <FoldedMarks quiet={quietMode?.quiet ?? false} />,
                    description:
                      [
                        quietMode?.quiet ? QUIET_MODE_DESCRIPTION.replace(/\.$/, '') : null,
                        updateReady ? UPDATE_READY_DESCRIPTION : null,
                      ]
                        .filter(Boolean)
                        .join('. ') || undefined,
                    menu: (close: () => void) => (
                      <>
                        {fullBoard && graphButton(true, close)}
                        {quietModeButton(true, close)}
                        {settingsButton(true, close)}
                      </>
                    ),
                  })}
                />
                <RailButton
                  label={expanded ? 'Collapse navigation' : 'Expand navigation'}
                  shortcut="toggleRail"
                  expanded={expanded}
                  onClick={() => setRailChoice(!expanded)}
                >
                  {expanded ? (
                    <PanelLeftClose aria-hidden className="size-5" />
                  ) : (
                    <PanelLeftOpen aria-hidden className="size-5" />
                  )}
                </RailButton>
              </div>
            </motion.aside>
          )}
          {desktop && workspace && <ActivitySidebar open={activityOpen} />}
          {/*
            A scrolled page bounces off its ends by `top`, which leaves its fixed docks and glass
            on the viewport where a transform would carry them. Boards scroll inside their own
            columns, which bounce their content (`lib/scrollBounce.ts`), so they stay unpositioned.
          */}
          <motion.div
            data-page-column=""
            className="flex min-w-0 flex-1 flex-col pr-[var(--safe-right)]"
            style={fullPage ? undefined : { position: 'relative', top: pageBounceY }}
          >
            {!fullPage && <PageHeader desktop={desktop} />}
            <main
              ref={mainRef}
              id="main-content"
              tabIndex={-1}
              className={cn(
                'min-h-0 flex-1 outline-none',
                fullPage ? 'h-dvh flex-none' : 'pb-[var(--dock-space)] md:pb-8',
              )}
            >
              {inSettingsHub ? (
                <SettingsHub
                  workspace={workspace}
                  project={isProjectSettings ? project : hubProject}
                >
                  <Outlet />
                </SettingsHub>
              ) : (
                <Outlet />
              )}
            </main>
          </motion.div>
        </div>
        <CommandPalette
          key={workspace?.id ?? 'none'}
          mode={palette?.mode ?? null}
          seed={palette?.seed ?? ''}
          share={palette?.share}
          onClose={closePalette}
          onModeChange={(mode, seed = '') => setPalette({ mode, seed })}
          onOpenTask={context.openTask}
        />
        <AppUpdatePrompt />
        <WebUpdatePrompt />
        <ShellForms form={form} onClose={() => setForm(null)} />
        {!desktop && <ProjectSwitcher open={switcherOpen} onClose={closeSwitcher} />}
        <NewTagHost />
        <ShortcutsHelp />
        <SignOutAccountHost />
      </DrawerHost>
      {/* Outside the host, whose screens are inert under a page of the drawer. */}
      <SyncingAnnouncement />
    </ShellContext.Provider>
  );
}

/**
 * A part of the rail that folds away to nothing, so what is below it glides rather than jumps.
 * `gap` is the one its column would leave around it. `atOnce` leaves the motion out.
 */
function RailFold({
  show,
  gap = 0,
  atOnce,
  children,
  ...props
}: {
  show: boolean;
  gap?: number;
  atOnce: boolean;
  children: ReactNode;
  'data-rail-graph'?: string;
}) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div
          {...props}
          className="shrink-0 overflow-hidden"
          initial={{ height: 0, marginTop: -gap, opacity: 0 }}
          animate={{ height: 'auto', marginTop: 0, opacity: 1 }}
          exit={{ height: 0, marginTop: -gap, opacity: 0 }}
          transition={atOnce ? { duration: 0 } : springs.pane}
        >
          {children}
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** On the account's avatar in a short rail: what the buttons in its menu would show. */
function FoldedMarks({ quiet }: { quiet: boolean }) {
  return (
    <>
      <UpdateDot className="absolute -top-0.5 -right-0.5 size-2.5 ring-2 ring-background" />
      {quiet && (
        <span
          data-color="amber"
          data-quiet-mode-mark=""
          className="absolute -right-1.5 -bottom-1 flex size-[1.125rem] items-center justify-center rounded-full bg-tint text-tint-accent ring-2 ring-background"
        >
          <WebhookOff className="size-3" strokeWidth={2.5} />
        </span>
      )}
    </>
  );
}

/**
 * A section's name in the open rail, and a short rule on the icon column in the shut one: both
 * laid out at once and faded by how open the rail is, never swapped.
 */
function RailHeading({ label }: { label: string }) {
  return (
    <div aria-hidden className="relative h-7 shrink-0 overflow-hidden">
      <span className="rail-label absolute inset-y-0 left-5 flex items-center whitespace-nowrap font-medium text-muted-foreground text-xs">
        {label}
      </span>
      {/* Centred on the icon column: the rail's 12 px inset, the row's 8 px and half its 40 px box. */}
      <span className="rail-shut absolute top-1/2 left-7 h-px w-6 bg-border" />
    </div>
  );
}

function RailButton({
  label,
  hintLabel,
  hint: showHint = true,
  shortcut,
  expanded,
  active,
  expandedControl,
  pressed,
  disabled,
  connected,
  badge,
  menuRoom = false,
  tall = false,
  children,
  onClick,
  href,
  tint,
  className,
  ref,
  ...forwarded
}: Omit<HTMLAttributes<HTMLElement>, 'children' | 'className' | 'onClick'> & {
  /** Taken with the rest of its props from an `asChild` trigger, such as a context menu's. */
  ref?: Ref<HTMLElement>;
  label: string;
  /** Extra tooltip and accessible description when status adds beyond `label` (e.g. active filters). */
  hintLabel?: string;
  /** False leaves the hint out, for a control whose own popover (or a wrapper's) says more. */
  hint?: boolean;
  /** A keyboard shortcut for the same action: the hint shows its keys, in either rail. */
  shortcut?: ShortcutId;
  expanded: boolean;
  active?: boolean;
  /** Panel toggle state (e.g. Search): sets `aria-expanded` instead of `aria-current="page"`. */
  expandedControl?: boolean;
  /** A view toggle (e.g. the dependency graph): sets `aria-pressed` instead of `aria-current`. */
  pressed?: boolean;
  /** Shown for its state but not usable now, such as quiet mode while offline. */
  disabled?: boolean;
  /**
   * Extends flush into the docked sidebar it opened (search, or Activity's) at the same
   * elevation, with concave fillets.
   */
  connected?: boolean;
  badge?: ReactNode;
  /** Leaves room at the end of the open row for a menu button laid over it. */
  menuRoom?: boolean;
  /**
   * A project's height: its app icon needs the taller row to sit concentric in it. The rail's
   * other rows are a little shorter, so the places, projects and foot read as their own groups.
   */
  tall?: boolean;
  /** A project's color: its icon takes it, and so does the row while it is the open one. */
  tint?: string | null;
  children: ReactNode;
  onClick: () => void;
  href?: string;
  className?: string;
}) {
  const props = {
    'aria-label': label,
    'aria-current':
      active && expandedControl === undefined && pressed === undefined
        ? ('page' as const)
        : undefined,
    'aria-expanded': expandedControl,
    'aria-pressed': pressed,
    'aria-disabled': disabled || undefined,
    'data-connected': connected ? '' : undefined,
    'data-color': tint ?? undefined,
    className: cn(
      'relative flex shrink-0 items-center px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
      tall ? 'h-12' : 'h-11',
      connected
        ? 'sidebar-rail-connected -mr-px w-[calc(100%+1px)] pr-5 font-semibold text-foreground'
        : cn(
            'w-full rounded-2xl',
            active
              ? cn('font-semibold', tint ? 'bg-tint' : 'bg-accent')
              : 'text-muted-foreground hover:bg-accent/60',
          ),
      disabled && 'cursor-default',
      className,
    ),
  };
  // Laid out for the open rail and clipped by the row, so the label and badge fade with the
  // rail's width instead of re-truncating or appearing in a row too narrow for them.
  const content = (
    <span className="flex min-w-0 flex-1 overflow-hidden">
      <span className="rail-span flex items-center gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center">{children}</span>
        <span
          aria-hidden={!expanded}
          className={cn('rail-label min-w-0 truncate whitespace-nowrap', menuRoom && 'mr-9')}
        >
          {label}
        </span>
        {badge && (
          <span aria-hidden={!expanded} className="rail-label ml-auto flex shrink-0 items-center">
            {badge}
          </span>
        )}
      </span>
    </span>
  );
  // A collapsed rail shows only icons, so each names itself beside the rail; extra status hints
  // (such as active search filters) also describe the control in both rail states.
  const hint = (control: ReactElement) => (
    <Hint
      {...forwarded}
      ref={ref}
      label={hintLabel ?? label}
      side="right"
      disabled={!showHint || (expanded && !hintLabel && !shortcut)}
      describe={showHint && Boolean(hintLabel)}
      shortcut={shortcut}
    >
      {control}
    </Hint>
  );
  if (href)
    return hint(
      <a
        {...props}
        // Opened in a new tab, the link stays with this tab's account (ADR 0016).
        href={pagePath(href)}
        onClick={(event) => {
          if (
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          event.preventDefault();
          onClick();
        }}
      >
        {content}
      </a>,
    );
  return hint(
    <button
      {...props}
      type="button"
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {content}
    </button>,
  );
}

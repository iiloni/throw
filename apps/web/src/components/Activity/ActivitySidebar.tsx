import { useNavigate } from '@tanstack/react-router';
import type { TaskNotification } from '@throw/shared';
import { CheckCheck, Maximize2, X } from 'lucide-react';
import { motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import { type KeyboardEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useShell } from '@/components/AppShell/shell';
import { board, canOpenTask, update } from '@/components/Board/state';
import { IconButton } from '@/components/IconButton/IconButton';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import type { ActivityFilter } from '@/lib/activityFeed';
import { useLocalRowsReady, useStatuses, useTasks } from '@/lib/collections';
import { useNotificationsSupport } from '@/lib/compatibility';
import { haptics } from '@/lib/haptics';
import { animateSteady, animateSteadySpring, curves, springs, stopSteady } from '@/lib/motion';
import { sidebarSlide } from '@/lib/navRail';
import { useNotificationSettings } from '@/lib/notificationSettings';
import { unreadIn, useVisibleNotifications } from '@/lib/notificationsState';
import { expandIntoActivityPage } from '@/lib/pageTransition';
import { useSyncStatus } from '@/lib/syncStatus';
import {
  ACTORS,
  type ActivityTab,
  ActivityTabs,
  FiltersMenu,
  GROUPINGS,
  KINDS,
  projectOptions,
  useActivityGrouping,
} from './ActivityControls';
import { ActivityAllTab } from './AllTab';
import { readAll } from './leaving';
import {
  ACTIVITY_SIDEBAR_WIDTH,
  activityColumn,
  activitySidebarView,
  closeActivitySidebar,
  expectSidebarHandoff,
  takeSidebarHandoff,
} from './sidebarState';
import { UnreadList } from './UnreadList';

const PANEL = 'activity-sidebar-panel';

/**
 * Activity as a sidebar out of the navigation rail (THR-280), so catching up leaves the board in
 * view: the rail's Activity row joins it, as Search joins the board's docked search, and the two
 * take turns. It springs open by painted frames and tells the page how wide it will rest
 * (`sidebarSlide`), so a board beside it lays out once, as it does beside the rail.
 *
 * A row opens its task on the board in view when the task is there, and otherwise on its own
 * project's board, with the sidebar still open.
 *
 * Trading places with the board's docked search, it neither slides in nor out: the column stays
 * where it stands and only its content changes, as search's does (`takeSidebarHandoff`). Growing
 * into the full page, it shuts in place too, and the page transition draws the growth.
 */
export function ActivitySidebar({ open }: { open: boolean }) {
  const reduced = useReducedMotion() ?? false;
  const frame = useRef<HTMLDivElement>(null);
  // Shared with search, which takes the column as it stands (`searchDocks`); set as it mounts,
  // and meaningless while it is not (a phone, or no workspace), where no board docks search.
  const width = activityColumn;
  useState(() => width.set(open ? ACTIVITY_SIDEBAR_WIDTH : 0));
  // Its content shows as it opens out of the rail, or fades in where search's was.
  const arrive = useMotionValue(1);
  const opacity = useTransform(() =>
    Math.min(arrive.get(), Math.min(1, width.get() / (ACTIVITY_SIDEBAR_WIDTH * 0.6))),
  );
  // Its lists are built only while it shows, and kept until it has slid shut.
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) setMounted(true);
  useLayoutEffect(() => {
    const target = open ? ACTIVITY_SIDEBAR_WIDTH : 0;
    const handoff = takeSidebarHandoff();
    if (width.get() === target) {
      if (!open) setMounted(false);
      return;
    }
    if (reduced || handoff || !frame.current) {
      stopSteady(width);
      width.set(target);
      sidebarSlide.set(null);
      if (!open) setMounted(false);
      if (!open || reduced || handoff !== 'search') return;
      // By painted frames: building its lists would eat the fade's opening frames.
      arrive.set(0);
      void animateSteady(arrive, 1, curves.enter);
      return () => {
        stopSteady(arrive);
        arrive.set(1);
      };
    }
    // From the width drawn now, so an interrupted slide turns where it is.
    sidebarSlide.set(frame.current.getBoundingClientRect().width - target);
    // No bounce: it is docked to the rail, and the page beside it should not rock.
    void animateSteadySpring(width, target, springs.pane).then(() => {
      sidebarSlide.set(null);
      if (!open) setMounted(false);
    });
    return () => stopSteady(width);
  }, [open, reduced, arrive]);
  useEffect(() => () => sidebarSlide.set(null), []);
  return (
    <motion.div
      ref={frame}
      data-activity-sidebar=""
      data-open={open ? '' : undefined}
      style={{ width }}
      className="sticky top-0 z-10 h-dvh shrink-0 overflow-hidden bg-[var(--search-surface)]"
    >
      {mounted && (
        <motion.div style={{ opacity }} className="h-full" inert={!open}>
          <SidebarContent open={open} />
        </motion.div>
      )}
    </motion.div>
  );
}

function SidebarContent({ open }: { open: boolean }) {
  const shell = useShell();
  const navigate = useNavigate();
  const root = useRef<HTMLElement>(null);
  const workspaceId = shell.workspace?.id ?? '';
  const projects = shell.projects;
  const view = activitySidebarView.use();
  const supported = useNotificationsSupport();
  const tab: ActivityTab = supported ? view.tab : 'all';
  const projectId =
    view.filter.projectId && projects.some((project) => project.id === view.filter.projectId)
      ? view.filter.projectId
      : null;
  const filter: ActivityFilter = { ...view.filter, projectId };
  const setTab = (next: ActivityTab) => activitySidebarView.set({ ...view, tab: next });
  const setFilter = (change: Partial<ActivityFilter>) =>
    activitySidebarView.set({ ...view, filter: { ...filter, ...change } });

  const boardState = board.use();
  // Only a board's open task is one of these rows: elsewhere the store holds a board left.
  const openTaskId = shell.board ? boardState.openTaskId : null;
  const { statuses } = useStatuses();
  const { tasks } = useTasks();
  const tasksById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const rows = useVisibleNotifications();
  const [grouping, setGrouping] = useActivityGrouping();
  const unread = useMemo(
    () => unreadIn(rows, { workspaceId, projectId: projectId ?? undefined }),
    [rows, workspaceId, projectId],
  );
  const settings = useNotificationSettings();
  const { offline } = useSyncStatus();
  const notificationsReady = useLocalRowsReady('notifications');

  /**
   * On the board in view when it holds the task, beside the sidebar; otherwise on the task's
   * own board, which the shell moves to with the sidebar still open.
   */
  const openTask = (projectOf: string, taskId: string, from: HTMLElement) => {
    const here = shell.board && (shell.crossBoard || shell.project?.id === projectOf);
    if (here && canOpenTask(taskId)) {
      update({ openTaskId: taskId, taskTrail: [] }, from);
      return;
    }
    if (here || !tasksById.has(taskId)) {
      toast('That task is not on this device yet', {
        description: 'It may have been deleted, or it is still syncing.',
      });
      return;
    }
    shell.openTask(projectOf, taskId);
  };

  // Whatever had focus when the sidebar opened (the rail's Activity) has it back when it closes.
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const active = document.activeElement;
    opener.current = active && !root.current?.contains(active) ? active : null;
    // Into its tabs, or without them (an older server) onto its own controls.
    const frame = requestAnimationFrame(() => {
      const element = root.current;
      (
        element?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
        element?.querySelector<HTMLElement>('[data-activity-close]')
      )?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open]);
  function dismiss() {
    closeActivitySidebar();
    const back = opener.current;
    if (back instanceof HTMLElement && back.isConnected) back.focus({ preventScroll: true });
    else document.querySelector<HTMLElement>('#main-content')?.focus({ preventScroll: true });
  }
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // A menu opened from here takes its own Escape first, and portals bubble through React.
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  }
  function openPage() {
    if (!workspaceId) return;
    // The sidebar grows into the page (styles.css's `expand`) rather than sliding shut beside it.
    expectSidebarHandoff('page');
    expandIntoActivityPage();
    void navigate({
      to: '/w/$workspaceId/activity',
      params: { workspaceId },
      search: {
        tab: tab === 'unread' ? undefined : tab,
        project: projectId ?? undefined,
        actor: tab === 'all' && filter.actor !== 'all' ? filter.actor : undefined,
        kind: tab === 'all' && filter.kind !== 'all' ? filter.kind : undefined,
      },
    });
  }

  return (
    <aside
      ref={root}
      id="activity-sidebar"
      aria-label="Activity"
      onKeyDown={onKeyDown}
      style={{ width: ACTIVITY_SIDEBAR_WIDTH }}
      // Its own surface is the page here: rings, fades and sticky headings match it.
      className="flex h-full flex-col [--background:var(--search-surface)]"
    >
      <header className="flex shrink-0 flex-col gap-2.5 px-4 pt-[calc(var(--safe-top)+1rem)] pb-2">
        <div className="flex h-9 items-center gap-0.5">
          <h2 className="min-w-0 flex-1 truncate font-bold font-display text-lg tracking-[-0.01em]">
            Activity
          </h2>
          {tab === 'unread' && unread.length > 0 && (
            <IconButton
              label={projectId ? 'Mark all read in this project' : 'Mark all read'}
              data-mark-all-read=""
              tooltipSide="bottom"
              onClick={() => {
                haptics.success();
                readAll(unread, workspaceId, projectId ?? undefined);
              }}
              className="size-8 rounded-lg text-brand-link [&_svg]:size-[1.125rem]"
            >
              <CheckCheck />
            </IconButton>
          )}
          <IconButton
            label="Open full page"
            data-activity-full-page=""
            tooltipSide="bottom"
            onClick={openPage}
            className="size-8 rounded-lg text-muted-foreground [&_svg]:size-4"
          >
            <Maximize2 />
          </IconButton>
          <IconButton
            label="Close activity"
            data-activity-close=""
            tooltipSide="bottom"
            onClick={dismiss}
            className="size-8 rounded-lg text-muted-foreground [&_svg]:size-[1.125rem]"
          >
            <X />
          </IconButton>
        </div>
        <div className="flex items-center gap-2">
          {supported && (
            <ActivityTabs tab={tab} unread={unread.length} onTab={setTab} panel={PANEL} compact />
          )}
          <div className="ml-auto">
            <FiltersMenu
              // Only what the menu shows: Unread keeps no actor or kind, and All's stay for it.
              onClear={() =>
                setFilter(
                  tab === 'all'
                    ? { projectId: null, actor: 'all', kind: 'all' }
                    : { projectId: null },
                )
              }
              choices={[
                {
                  label: 'Project',
                  value: projectId ?? '',
                  options: projectOptions(projects),
                  onChange: (value) => setFilter({ projectId: value || null }),
                },
                ...(tab === 'all'
                  ? [
                      {
                        label: 'Who',
                        value: filter.actor,
                        options: ACTORS,
                        onChange: (actor: string) =>
                          setFilter({ actor: actor as ActivityFilter['actor'] }),
                      },
                      {
                        label: 'Changes',
                        value: filter.kind,
                        options: KINDS,
                        onChange: (kind: string) =>
                          setFilter({ kind: kind as ActivityFilter['kind'] }),
                      },
                    ]
                  : []),
                {
                  label: 'Group',
                  value: grouping,
                  options: GROUPINGS,
                  onChange: (value) => setGrouping(value as typeof grouping),
                  filter: false,
                },
              ]}
            />
          </div>
        </div>
      </header>
      {/* A mask on the scroller would stop the day headings' glass blurring what passes under it. */}
      <ScrollArea edges={tab !== 'all'} className="min-h-0 flex-1 [--scrollbar-inset:0.375rem]">
        <ScrollAreaViewport>
          <div
            className="px-3 pt-1 pb-[max(1.5rem,calc(var(--safe-bottom)+0.75rem))]"
            {...(supported
              ? { id: PANEL, role: 'tabpanel', 'aria-label': tab === 'unread' ? 'Unread' : 'All' }
              : {})}
          >
            {tab === 'unread' ? (
              <UnreadList
                rows={rows}
                workspaceId={workspaceId}
                projectId={projectId}
                projects={projects}
                tasks={tasksById}
                mutedProjectIds={settings.mutedProjectIds}
                openTaskId={openTaskId}
                loading={!notificationsReady}
                online={!offline}
                onOpen={(row: TaskNotification, from) => openTask(row.projectId, row.taskId, from)}
                onShowOnBoard={(row) => shell.openTask(row.projectId, row.taskId)}
                grouping={grouping}
                compact
              />
            ) : (
              <ActivityAllTab
                workspaceId={workspaceId}
                filter={filter}
                statuses={statuses}
                openTaskId={openTaskId}
                onClearFilters={() => setFilter({ projectId: null, actor: 'all', kind: 'all' })}
                onOpen={(item, from) => openTask(item.project.id, item.task.id, from)}
                grouping={grouping}
                compact
              />
            )}
          </div>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollArea>
    </aside>
  );
}

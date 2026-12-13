import { useRouterState } from '@tanstack/react-router';
import type { Project } from '@throw/shared';
import {
  Bell,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns3,
  Layers,
  type LucideIcon,
  Network,
  Pencil,
  Plus,
  Settings,
  Settings2,
  SlidersHorizontal,
  Trash2,
  Webhook,
  WebhookOff,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { accountLabel } from '@/components/AccountAvatar/AccountAvatar';
import { AccountList } from '@/components/AccountSwitcher/AccountList';
import { AccountSwipeButton } from '@/components/AccountSwitcher/AccountSwipeButton';
import { useDeviceAccounts } from '@/components/AccountSwitcher/deviceAccounts';
import { unreadLabel } from '@/components/Activity/summary';
import { useWorkspaceUnread } from '@/components/Activity/useWorkspaceUnread';
import { AnimatedHeight } from '@/components/AnimatedHeight/AnimatedHeight';
import {
  QuietModeHeading,
  QuietModeQueueBody,
  type QuietModeQueueView,
  type QuietModeState,
} from '@/components/AppShell/QuietModeQueue';
import { useShell } from '@/components/AppShell/shell';
import { BoardSettingsControls } from '@/components/Board/BoardSettingsPanel';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { UpdateDot } from '@/components/UpdateDot/UpdateDot';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { UPDATE_READY_DESCRIPTION, useUpdateReady } from '@/lib/updateReady';
import { cn } from '@/lib/utils';
import { quietModeHint, useQuietModeQueue, useWebhookQuietMode } from '@/lib/webhookQuietMode';

type View = 'projects' | 'workspaces' | 'accounts' | 'board' | 'queued';

/** Tiles past this many arrive together, so a long list is never kept waiting. */
const STAGGERED = 8;

/**
 * The phone's project switcher: a drawer page (ADR 0009) of the workspace's projects
 * as tinted tiles, low on the screen where a thumb reaches them. It reads top to bottom from
 * where it stands to where it goes: the account and the workspace share one quiet group, with
 * the workspace's quiet mode under them while it has webhooks; the workspace's own places,
 * Activity and All projects, are a pair of short tiles; then the projects under their count and
 * New project; and settings and the trash are a footer below. On a board the footer also opens
 * the board's display settings in the switcher, so a toggle shows on the board behind without
 * leaving it. A swipe across the account's avatar changes to the next account on the device
 * (ADR 0016).
 */
export function ProjectSwitcher({ open, onClose }: { open: boolean; onClose: () => void }) {
  const shell = useShell();
  const updateReady = useUpdateReady();
  const reduced = useReducedMotion() ?? false;
  const [view, setView] = useState<View>('projects');
  // Every opening starts on the projects.
  useEffect(() => {
    if (open) setView('projects');
  }, [open]);
  // Back and Escape step back to the projects before they close the switcher.
  const dismiss = useCallback(() => {
    if (view === 'projects') return false;
    setView('projects');
    return true;
  }, [view]);

  /** Closes the switcher, then acts: a form opening takes the drawer's page in its place. */
  const then = (action: () => void) => () => {
    onClose();
    action();
  };
  /*
   * A board switch leaves the switcher open until the next board commits, inside the page's
   * cross-fade. Closing first put the half-closed drawer and its scrim in the outgoing snapshot,
   * held while the board rendered and then dropped in a frame; this way the page dissolves from
   * what was on screen while the live drawer closes over it. The router sets the resolved
   * location inside the transition; `location` changes as navigation starts, before the
   * outgoing snapshot is taken. `leaving` is the page a switch waits to leave.
   */
  const pathname = useRouterState({ select: (state) => state.resolvedLocation?.pathname });
  const leaving = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (leaving.current === null || leaving.current === (pathname ?? '')) return;
    leaving.current = null;
    onClose();
  }, [pathname, onClose]);
  const switchTo = (action: (() => void) | false) => () => {
    if (!action) return onClose();
    leaving.current = pathname ?? '';
    action();
  };
  const { workspace, project } = shell;
  const { accounts, current: account } = useDeviceAccounts();
  const quietMode = useWebhookQuietMode(workspace?.id);
  const unread = useWorkspaceUnread(workspace?.id);
  const quiet = !!workspace && !!quietMode?.quiet;
  // What waits is told only while quiet mode holds it: ending it here, or elsewhere, sent it.
  useEffect(() => {
    if (view === 'queued' && !quiet) setView('projects');
  }, [view, quiet]);
  const titles: Record<View, string> = {
    projects: 'Projects',
    workspaces: 'Workspaces',
    accounts: 'Accounts',
    board: 'Board settings',
    queued: 'Queued webhooks',
  };

  return (
    <ManagementSurface open={open} title={titles[view]} onClose={onClose} dismiss={dismiss} fit>
      <AnimatedHeight anchor="top">
        {/* The view leaving lifts out of the flow, so the height springs to the arriving one. */}
        <div className="relative">
          <AnimatePresence initial={false} mode="popLayout">
            <motion.div
              key={view}
              data-switcher-view={view}
              className="flex flex-col gap-4 pt-1 pb-1"
              initial={{ opacity: 0, x: reduced ? 0 : view === 'projects' ? -24 : 24 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{
                opacity: 0,
                x: reduced ? 0 : view === 'projects' ? -24 : 24,
                transition: { duration: reduced ? 0 : 0.14, ease: 'easeIn' },
              }}
              transition={reduced ? { duration: 0 } : springs.smooth}
            >
              {view === 'projects' ? (
                <>
                  {/*
                    Where the switcher stands: the account and workspace, with the workspace's
                    webhooks under them while there are any, as one quiet group.
                  */}
                  {(account || workspace) && (
                    <div
                      data-switcher-context=""
                      className="flex flex-col gap-1 rounded-[1.25rem] bg-foreground/[0.04] p-1"
                    >
                      <div className="grid grid-cols-2 gap-1">
                        {account && (
                          <AccountSwipeButton
                            accounts={accounts}
                            current={account}
                            avatarClassName="mx-0.5"
                            onClick={() => setView('accounts')}
                            className={cn(pairClass, !workspace && 'col-span-2')}
                          >
                            <PairText label="Account" value={accountLabel(account)} />
                            <PairCount count={accounts.length} />
                          </AccountSwipeButton>
                        )}
                        {workspace && (
                          <button
                            type="button"
                            aria-label={`Workspace: ${workspace.name}`}
                            onClick={() => setView('workspaces')}
                            className={cn(pairClass, !account && 'col-span-2')}
                          >
                            <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-foreground/[0.07]">
                              <Layers aria-hidden className="size-4" />
                            </span>
                            <PairText label="Workspace" value={workspace.name} />
                            <PairCount count={shell.workspaces.length} />
                          </button>
                        )}
                      </div>
                      {workspace && quietMode && (
                        <QuietModeRow {...quietMode} onShowQueued={() => setView('queued')} />
                      )}
                    </div>
                  )}
                  {workspace && (
                    <>
                      {/* The workspace's own places, side by side, before any one project. */}
                      <nav aria-label="Workspace" className="grid grid-cols-2 gap-2.5">
                        <ActivityTile
                          active={shell.activity}
                          unread={unread}
                          onSelect={switchTo(!shell.activity && shell.goActivity)}
                        />
                        <AllProjectsTile
                          active={shell.crossBoard}
                          onSelect={switchTo(!shell.crossBoard && shell.goBoard)}
                        />
                      </nav>
                      <div className="flex flex-col gap-2">
                        <div className="flex min-h-9 items-center justify-between gap-3 pl-1">
                          <span className="text-muted-foreground text-xs tabular-nums">
                            {projectCount(shell.projects.length)}
                          </span>
                          <button
                            type="button"
                            onClick={then(() => shell.openForm({ kind: 'new-project', workspace }))}
                            // A 44 px target around a pill no heavier than the label beside it.
                            className="group -my-1 flex min-h-11 items-center rounded-full font-medium text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <span className="flex h-9 items-center gap-1.5 rounded-full bg-foreground/[0.06] pr-3.5 pl-2.5 transition-colors group-active:bg-foreground/[0.1]">
                              <Plus aria-hidden className="size-4" />
                              New project
                            </span>
                          </button>
                        </div>
                        <nav
                          aria-label="Projects in this workspace"
                          className="grid grid-cols-2 gap-2.5"
                        >
                          {shell.projects.map((item, index) => (
                            <ProjectTile
                              key={item.id}
                              project={item}
                              index={index}
                              reduced={reduced}
                              active={
                                !shell.crossBoard &&
                                !shell.activity &&
                                !shell.settings &&
                                project?.id === item.id
                              }
                              onSelect={switchTo(
                                (shell.crossBoard ||
                                  shell.activity ||
                                  shell.settings ||
                                  project?.id !== item.id) &&
                                  (() => shell.selectProject(item.workspaceId, item.id)),
                              )}
                            />
                          ))}
                        </nav>
                      </div>
                    </>
                  )}
                  <div className="grid auto-cols-fr grid-flow-col gap-1.5 border-t pt-3">
                    {shell.board && (
                      <FooterAction
                        icon={shell.view === 'graph' ? Columns3 : Network}
                        label={shell.view === 'graph' ? 'Show the board' : 'Dependency graph'}
                        short={shell.view === 'graph' ? 'Board' : 'Graph'}
                        onSelect={then(() =>
                          shell.showView(shell.view === 'graph' ? 'board' : 'graph'),
                        )}
                      />
                    )}
                    {shell.board && (
                      <FooterAction
                        icon={Settings2}
                        label="Board settings"
                        short="Board"
                        onSelect={() => setView('board')}
                      />
                    )}
                    {project && !shell.crossBoard && (
                      <FooterAction
                        icon={SlidersHorizontal}
                        label="Project settings"
                        short="Project"
                        onSelect={then(() => shell.goProjectSettings(project))}
                      />
                    )}
                    <FooterAction
                      icon={Settings}
                      label="Settings"
                      description={updateReady ? UPDATE_READY_DESCRIPTION : undefined}
                      badge={<UpdateDot className="absolute -top-0.5 -right-0.5" />}
                      onSelect={then(shell.goSettings)}
                    />
                    {workspace && (
                      <FooterAction
                        icon={Trash2}
                        label="Workspace trash"
                        short="Trash"
                        onSelect={then(() => shell.goTrash())}
                      />
                    )}
                  </div>
                </>
              ) : view === 'board' ? (
                <>
                  <BackToProjects onSelect={() => setView('projects')} />
                  {/* The same controls as Settings' General page; the board behind follows each one. */}
                  <section aria-label="Board settings" className="flex flex-col">
                    <BoardSettingsControls includeTheme={false} crossBoard={shell.crossBoard} />
                  </section>
                </>
              ) : view === 'queued' && quietMode ? (
                <>
                  <BackToProjects onSelect={() => setView('projects')} />
                  <QueuedView workspaceId={workspace?.id} mode={quietMode} />
                </>
              ) : view === 'accounts' ? (
                <>
                  <BackToProjects onSelect={() => setView('projects')} />
                  <AccountList onLeave={onClose} className="-mx-1" />
                </>
              ) : (
                <>
                  <BackToProjects onSelect={() => setView('projects')} />
                  <ul aria-label="Workspaces" className="flex flex-col gap-1.5">
                    {shell.workspaces.map((item) => {
                      const active = item.id === workspace?.id;
                      return (
                        <li key={item.id}>
                          <Row
                            icon={Layers}
                            active={active}
                            onSelect={switchTo(!active && (() => shell.selectWorkspace(item.id)))}
                          >
                            {item.name}
                          </Row>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="flex flex-col gap-1.5 border-t pt-3">
                    <Row
                      icon={Plus}
                      quiet
                      onSelect={then(() => shell.openForm({ kind: 'new-workspace' }))}
                    >
                      New workspace
                    </Row>
                    {workspace && (
                      <Row
                        icon={Pencil}
                        quiet
                        onSelect={then(() => shell.openForm({ kind: 'edit-workspace', workspace }))}
                      >
                        Rename workspace
                      </Row>
                    )}
                    {workspace && (
                      <Row icon={Settings} quiet onSelect={then(shell.goWorkspaceSettings)}>
                        Workspace settings
                      </Row>
                    )}
                  </div>
                </>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </AnimatedHeight>
    </ManagementSurface>
  );
}

/** The account and the workspace, side by side over the tiles. */
const pairClass =
  'flex min-h-12 min-w-0 items-center gap-2 rounded-2xl px-1.5 text-left outline-none transition-colors active:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring';

function PairText({ label, value }: { label: string; value: string }) {
  return (
    <span className="min-w-0 flex-1">
      <span className="block text-muted-foreground text-xs">{label}</span>
      <span className="block truncate font-semibold text-sm">{value}</span>
    </span>
  );
}

/** How many there are to switch between, when there is a choice, and the way to their view. */
function PairCount({ count }: { count: number }) {
  return (
    <span className="flex shrink-0 items-center text-muted-foreground text-xs tabular-nums">
      {count > 1 && count}
      <ChevronRight aria-hidden className="size-3.5" />
    </span>
  );
}

const tileClass =
  'relative flex min-h-[6.5rem] flex-col items-start justify-between gap-3 rounded-[1.25rem] p-3.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring';

function Tile({
  label,
  active,
  tint,
  row = false,
  className,
  onSelect,
  children,
  ...props
}: {
  label: string;
  active?: boolean;
  tint?: string;
  /** A short tile laid out in a row, whose check stands at its middle rather than its corner. */
  row?: boolean;
  'aria-description'?: string;
  'data-switcher-activity'?: string;
  className?: string;
  onSelect: () => void;
  children: ReactNode;
}) {
  const reduced = useReducedMotion();
  return (
    <motion.button
      {...props}
      type="button"
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      data-color={tint}
      whileTap={reduced ? undefined : { scale: 0.96 }}
      transition={springs.snappy}
      onClick={onSelect}
      className={cn(tileClass, className)}
    >
      {children}
      {active && (
        <span
          aria-hidden
          className={cn(
            'absolute right-3 flex size-6 items-center justify-center rounded-full bg-foreground text-background',
            row ? 'top-1/2 -translate-y-1/2' : 'top-3',
          )}
        >
          <Check className="size-3.5" strokeWidth={3} />
        </span>
      )}
    </motion.button>
  );
}

/** How many projects the workspace has, over their tiles. */
function projectCount(count: number) {
  if (count === 0) return 'No projects yet';
  return count === 1 ? '1 project' : `${count} projects`;
}

/** A place in the workspace beside its projects: a short neutral tile in their row. */
const placeClass =
  'min-h-14 min-w-0 flex-row items-center justify-start gap-3 bg-foreground/[0.06] py-2.5 pr-3 pl-2.5';
const placeActive = 'bg-foreground/[0.1] pr-11 shadow-[inset_0_1px_0_var(--glass-highlight)]';

function PlaceIcon({ children }: { children: ReactNode }) {
  return (
    <span className="relative flex size-9 shrink-0 items-center justify-center rounded-xl bg-background/70">
      {children}
    </span>
  );
}

function AllProjectsTile({ active, onSelect }: { active: boolean; onSelect: () => void }) {
  return (
    <Tile
      label="All projects"
      active={active}
      row
      onSelect={onSelect}
      className={cn(placeClass, active && placeActive)}
    >
      <PlaceIcon>
        <Columns3 aria-hidden className="size-[1.125rem]" />
      </PlaceIcon>
      <span className="min-w-0 truncate font-semibold text-sm">All projects</span>
    </Tile>
  );
}

/** The workspace's Activity, counting the tasks with unread activity while it is elsewhere. */
function ActivityTile({
  active,
  unread,
  onSelect,
}: {
  active: boolean;
  unread: number;
  onSelect: () => void;
}) {
  return (
    <Tile
      label="Activity"
      active={active}
      row
      aria-description={unread > 0 ? unreadLabel(unread) : undefined}
      data-switcher-activity=""
      onSelect={onSelect}
      className={cn(placeClass, active && placeActive)}
    >
      <PlaceIcon>
        <Bell aria-hidden className="size-[1.125rem]" />
      </PlaceIcon>
      <span className="min-w-0 flex-1 truncate font-semibold text-sm">Activity</span>
      {unread > 0 && !active && (
        <span
          aria-hidden
          data-unread-count=""
          className="flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-brand px-1.5 font-semibold text-[0.6875rem] text-brand-foreground tabular-nums"
        >
          {unread > 99 ? '99+' : unread}
        </span>
      )}
    </Tile>
  );
}

function ProjectTile({
  project,
  active,
  index,
  reduced,
  onSelect,
}: {
  project: Project;
  active: boolean;
  index: number;
  reduced: boolean;
  onSelect: () => void;
}) {
  return (
    // The tiles settle in one after another as the drawer rises, as Catch's grid does.
    <motion.div
      className="flex"
      initial={reduced ? false : { opacity: 0, y: 12, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ ...springs.smooth, delay: Math.min(index, STAGGERED) * 0.025 }}
    >
      <Tile
        label={project.name}
        active={active}
        tint={project.color}
        onSelect={onSelect}
        className={cn(
          'w-full bg-tint',
          active &&
            'shadow-[inset_0_0_0_2px_var(--tint-accent),inset_0_1px_0_var(--glass-highlight)]',
        )}
      >
        {/* A line icon sits on a squircle; an uploaded app icon is its own and fills the slot. */}
        <span className="flex size-10 items-center justify-center rounded-xl bg-background/55 text-tint-accent shadow-[inset_0_1px_0_var(--glass-highlight)] has-[>[data-project-icon=custom]]:bg-transparent has-[>[data-project-icon=custom]]:shadow-none">
          <ProjectIcon name={project.icon} className="size-5" customClassName="size-10" />
        </span>
        <span className="flex w-full min-w-0 flex-col">
          <span className="line-clamp-2 break-words font-semibold text-[0.9375rem] leading-snug">
            {project.name}
          </span>
          {project.key && (
            <span aria-hidden className="font-medium text-tint-accent text-xs tracking-wide">
              {project.key}
            </span>
          )}
        </span>
      </Tile>
    </motion.div>
  );
}

function FooterAction({
  icon: Icon,
  label,
  short,
  description,
  badge,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  /** What the button shows where the footer is narrow; the full label still names it. */
  short?: string;
  /** Status the badge shows, for assistive technology. */
  description?: string;
  /** A mark over the icon's corner, such as `UpdateDot`. */
  badge?: ReactNode;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={short ? label : undefined}
      aria-description={description}
      onClick={onSelect}
      className="flex min-h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-2xl px-1 text-muted-foreground text-xs outline-none transition-colors active:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="relative flex">
        <Icon aria-hidden className="size-5" />
        {badge}
      </span>
      {/* Large text wraps to a second line rather than cutting the label off. */}
      <span className="line-clamp-2 max-w-full text-balance text-center leading-tight">
        {short ?? label}
      </span>
    </button>
  );
}

/**
 * Quiet mode for the workspace's webhooks (ADR 0015), shown while there is a webhook to pause
 * or quiet mode to end. The row's main button is the toggle, pressed and amber while webhooks
 * wait, as the rail's is; while it is on, the button at its end opens what waits (THR-271), as
 * the rail's hover card shows it. Offline the toggle stays as a reminder but cannot be changed,
 * and what waits shows as last seen.
 */
function QuietModeRow({
  quiet,
  usable,
  toggle,
  onShowQueued,
}: {
  quiet: boolean;
  usable: boolean;
  toggle: () => void;
  onShowQueued: () => void;
}) {
  const Icon = quiet ? WebhookOff : Webhook;
  const reduced = useReducedMotion() ?? false;
  return (
    <div className="flex gap-1">
      <button
        type="button"
        aria-pressed={quiet}
        aria-label="Quiet mode"
        aria-description={quietModeHint(quiet, usable)}
        disabled={!usable}
        data-quiet-mode={quiet ? 'on' : 'off'}
        data-color={quiet ? 'amber' : undefined}
        onClick={() => {
          haptics.toggle();
          toggle();
        }}
        className={cn(
          'flex min-h-12 min-w-0 flex-1 items-center gap-2 rounded-2xl px-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
          quiet
            ? 'bg-tint shadow-[inset_0_1px_0_var(--glass-highlight)] active:bg-tint/80'
            : 'active:bg-foreground/[0.06]',
        )}
      >
        <span
          className={cn(
            'flex size-8 shrink-0 items-center justify-center rounded-xl transition-colors',
            quiet
              ? 'bg-background/55 text-tint-accent shadow-[inset_0_1px_0_var(--glass-highlight)]'
              : 'bg-foreground/[0.07]',
          )}
        >
          <Icon aria-hidden className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-muted-foreground text-xs">Quiet mode</span>
          <span className="block truncate font-semibold text-sm">
            {quiet ? 'Webhooks paused' : 'Webhooks sending'}
          </span>
        </span>
      </button>
      <AnimatePresence initial={false}>
        {quiet && (
          <motion.button
            key="queued"
            type="button"
            aria-label="Queued webhooks"
            onClick={onShowQueued}
            initial={{ opacity: 0, scale: reduced ? 1 : 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: reduced ? 1 : 0.9 }}
            transition={reduced ? { duration: 0 } : springs.snappy}
            className="flex min-h-12 shrink-0 items-center justify-center gap-0.5 rounded-2xl bg-foreground/[0.06] pr-2 pl-3 font-medium text-foreground text-xs outline-none transition-colors active:bg-foreground/[0.1] focus-visible:ring-2 focus-visible:ring-ring"
          >
            Queued
            <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * What quiet mode holds, as the rail's hover card tells it, read again each time it opens. The
 * drawer's page scrolls, so every webhook and task the server sent is listed.
 */
function QueuedView({
  workspaceId,
  mode,
}: {
  workspaceId: string | undefined;
  mode: QuietModeState;
}) {
  const queue: QuietModeQueueView = useQuietModeQueue(workspaceId, true);
  return (
    <section
      aria-label="Queued webhooks"
      data-quiet-mode-queue=""
      className="flex flex-col gap-2.5 text-sm"
    >
      <QuietModeHeading mode={mode} />
      <QuietModeQueueBody mode={mode} queue={queue} limit={Number.POSITIVE_INFINITY} />
    </section>
  );
}

function BackToProjects({ onSelect }: { onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className="-ml-1 flex min-h-11 items-center gap-1 self-start rounded-xl pr-3 pl-1 text-muted-foreground text-sm outline-none active:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring"
    >
      <ChevronLeft aria-hidden className="size-4" />
      Projects
    </button>
  );
}

function Row({
  icon: Icon,
  active,
  quiet,
  onSelect,
  children,
}: {
  icon: LucideIcon;
  active?: boolean;
  quiet?: boolean;
  onSelect: () => void;
  children: string;
}) {
  return (
    <button
      type="button"
      aria-current={active ? 'true' : undefined}
      onClick={onSelect}
      className={cn(
        'flex min-h-12 w-full items-center gap-3 rounded-2xl px-3 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
        active
          ? 'bg-foreground/[0.08] font-semibold shadow-[inset_0_1px_0_var(--glass-highlight)]'
          : 'active:bg-foreground/[0.06]',
        quiet && 'text-muted-foreground',
      )}
    >
      <Icon aria-hidden className="size-[1.125rem] shrink-0" />
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {active && <Check aria-hidden className="size-4 shrink-0" />}
    </button>
  );
}

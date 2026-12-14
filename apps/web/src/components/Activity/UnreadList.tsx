import type { Project, Task, TaskNotification } from '@throw/shared';
import {
  AtSign,
  BellOff,
  Check,
  CheckCheck,
  MoreHorizontal,
  Reply,
  SquareKanban,
} from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import { useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { IconButton } from '@/components/IconButton/IconButton';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { relativeTime } from '@/components/TaskDetails/history';
import { useDesktop } from '@/lib/media';
import { useAgent } from '@/lib/mentionables';
import { curves } from '@/lib/motion';
import { setProjectMuted } from '@/lib/notificationSettings';
import { isUnread, markNotificationRead, unreadIn } from '@/lib/notificationsState';
import { cn } from '@/lib/utils';
import { actorName, addressed, notificationSummary } from './summary';
import { useNow } from './useNow';

/**
 * The Unread tab (ADR 0023): one row per task with activity the reader has not seen, the latest
 * first. Opening a row reads it, as opening the task anywhere does; the open one stays in the
 * list, read, until another is opened, so the list does not jump out from under the reader.
 */
export function UnreadList({
  rows,
  workspaceId,
  projectId,
  projects,
  tasks,
  mutedProjectIds,
  openTaskId,
  loading,
  online,
  onOpen,
  onShowOnBoard,
  compact = false,
}: {
  /** Every notification on the device outside the trash (`useVisibleNotifications`). */
  rows: readonly TaskNotification[];
  workspaceId: string;
  projectId: string | null;
  projects: readonly Project[];
  tasks: ReadonlyMap<string, Task>;
  mutedProjectIds: readonly string[];
  openTaskId: string | null;
  loading: boolean;
  /** Muting is a request to the server, and needs a connection. */
  online: boolean;
  onOpen: (row: TaskNotification, from: HTMLElement) => void;
  onShowOnBoard: (row: TaskNotification) => void;
  /** The sidebar's calmer rows: two lines, with their actions shown on hover or focus. */
  compact?: boolean;
}) {
  const [kept, setKept] = useState<string | null>(null);
  // The row opened stays until the open task changes again: its read is the reader's own doing.
  const [seenOpen, setSeenOpen] = useState(openTaskId);
  if (seenOpen !== openTaskId) {
    setSeenOpen(openTaskId);
    if (kept !== null && openTaskId !== kept) setKept(null);
  }
  const shown = useMemo(() => {
    const scope = { workspaceId, projectId: projectId ?? undefined };
    const unread = unreadIn(rows, scope);
    const held = kept === null ? undefined : rows.find((row) => row.taskId === kept);
    if (!held || unread.includes(held)) return unread;
    if (held.workspaceId !== workspaceId || (projectId !== null && held.projectId !== projectId))
      return unread;
    return [...unread, held].sort((a, b) => Date.parse(b.lastEventAt) - Date.parse(a.lastEventAt));
  }, [rows, workspaceId, projectId, kept]);
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );
  const now = useNow();
  const reduced = useReducedMotion();
  const Row = compact ? CompactUnreadRow : UnreadRow;
  if (shown.length === 0)
    return loading ? (
      <p role="status" className="px-6 py-10 text-center text-muted-foreground text-sm">
        Loading activity…
      </p>
    ) : (
      <EmptyState icon={CheckCheck} title="You’re all caught up" compact={compact}>
        {projectId
          ? 'Nothing new in this project. Mentions, replies, comments and moves from others show up here.'
          : 'Mentions, replies, comments and moves from others show up here.'}
      </EmptyState>
    );
  return (
    <ul
      aria-label="Unread activity"
      className={cn('flex flex-col', compact ? 'gap-0.5' : 'gap-1.5')}
    >
      <AnimatePresence initial={false}>
        {shown.map((row) => (
          <motion.li
            key={row.taskId}
            layout={reduced ? false : 'position'}
            exit={
              reduced
                ? { opacity: 0, transition: curves.fade }
                : { opacity: 0, height: 0, transition: curves.fold }
            }
            transition={curves.fold}
            className="overflow-clip"
          >
            <Row
              row={row}
              project={projectsById.get(row.projectId)}
              task={tasks.get(row.taskId)}
              muted={mutedProjectIds.includes(row.projectId)}
              open={row.taskId === openTaskId}
              online={online}
              now={now}
              onOpen={(from) => {
                setKept(row.taskId);
                onOpen(row, from);
              }}
              onShowOnBoard={() => onShowOnBoard(row)}
            />
          </motion.li>
        ))}
      </AnimatePresence>
    </ul>
  );
}

function UnreadRow({
  row,
  project,
  task,
  muted,
  open,
  online,
  now,
  onOpen,
  onShowOnBoard,
}: RowProps) {
  const unread = isUnread(row);
  const to = addressed(row);
  const described = useId();
  const title = task?.title || row.latestSummary.title || 'Untitled task';
  const key = row.latestSummary.taskKey;
  const actor = row.latestActor;
  const agent = useAgent(row.workspaceId, actor.kind === 'agent' ? actor.agentId : null);
  return (
    <div
      data-activity-row={row.taskId}
      data-unread={unread ? '' : undefined}
      data-addressed={to ?? undefined}
      data-color={project?.color}
      className={cn(
        'group relative flex items-stretch rounded-2xl transition-colors',
        open ? 'bg-accent' : 'hover:bg-accent/50',
      )}
    >
      <button
        type="button"
        aria-current={open ? 'true' : undefined}
        aria-label={`${key} ${title}`}
        aria-describedby={`${described}-what ${described}-who ${described}-when`}
        onClick={(event) => onOpen(event.currentTarget)}
        className="flex min-w-0 flex-1 items-start gap-3 rounded-2xl py-3 pr-2 pl-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="relative mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl bg-tint text-tint-accent has-[>[data-project-icon=custom]]:bg-transparent">
          <ProjectIcon
            name={project?.icon ?? null}
            className="size-[1.125rem]"
            customClassName="size-9"
          />
          {unread && (
            <span
              aria-hidden
              data-unread-dot=""
              className="absolute -top-0.5 -right-0.5 size-2.5 rounded-full bg-brand ring-2 ring-background"
            />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="shrink-0 font-medium text-muted-foreground text-xs tabular-nums">
              {key}
            </span>
            <span className={cn('min-w-0 flex-1 truncate text-sm', unread && 'font-semibold')}>
              {title}
            </span>
            <time
              id={`${described}-when`}
              dateTime={row.lastEventAt}
              className="shrink-0 text-muted-foreground text-xs tabular-nums"
            >
              {relativeTime(row.lastEventAt, now)}
            </time>
          </span>
          <span id={`${described}-what`} className="flex min-w-0 items-center gap-1.5 text-sm">
            {to && (
              <span
                data-color="mint"
                className="flex shrink-0 items-center gap-1 rounded-md bg-tint px-1.5 py-px font-medium text-tint-accent text-xs"
              >
                {to === 'mention' ? (
                  <AtSign aria-hidden className="size-3" />
                ) : (
                  <Reply aria-hidden className="size-3" />
                )}
                {to === 'mention' ? 'Mention' : 'Reply'}
              </span>
            )}
            <span data-activity-summary="" className="min-w-0 truncate text-foreground/80">
              {notificationSummary(row)}
            </span>
          </span>
          <span
            id={`${described}-who`}
            className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs"
          >
            {actor.kind === 'agent' && (
              <AgentAvatar agent={agent} className="size-4 [&_svg]:size-2.5" />
            )}
            <span className="truncate">{actorName(actor)}</span>
            {project && (
              <>
                <span aria-hidden>·</span>
                <span className="truncate">{project.name}</span>
              </>
            )}
          </span>
        </span>
      </button>
      <div className="flex shrink-0 items-start gap-0.5 py-2 pr-2">
        <RowActions
          row={row}
          project={project}
          muted={muted}
          online={online}
          onShowOnBoard={onShowOnBoard}
        />
      </div>
    </div>
  );
}

type RowProps = {
  row: TaskNotification;
  project: Project | undefined;
  task: Task | undefined;
  muted: boolean;
  open: boolean;
  online: boolean;
  now: Date;
  onOpen: (from: HTMLElement) => void;
  onShowOnBoard: () => void;
};

/**
 * The sidebar's row (THR-280): the title and when on the first line, and on the second what
 * happened, who did it and the task's key. Marking read and the row's menu wait over its end
 * until a pointer rests on it or focus reaches it, so a long list reads as a list.
 */
function CompactUnreadRow({
  row,
  project,
  task,
  muted,
  open,
  online,
  now,
  onOpen,
  onShowOnBoard,
}: RowProps) {
  const unread = isUnread(row);
  const to = addressed(row);
  const described = useId();
  const title = task?.title || row.latestSummary.title || 'Untitled task';
  const key = row.latestSummary.taskKey;
  const actor = row.latestActor;
  const agent = useAgent(row.workspaceId, actor.kind === 'agent' ? actor.agentId : null);
  return (
    <div
      data-activity-row={row.taskId}
      data-unread={unread ? '' : undefined}
      data-addressed={to ?? undefined}
      data-color={project?.color}
      data-compact=""
      className={cn(
        // Solid, so the actions can fade in over its end on the same colour.
        'group/row relative flex items-stretch rounded-xl bg-[var(--row-fill)] transition-colors',
        open
          ? '[--row-fill:var(--accent)]'
          : '[--row-fill:var(--background)] hover:[--row-fill:color-mix(in_srgb,var(--accent)_50%,var(--background))]',
      )}
    >
      <button
        type="button"
        aria-current={open ? 'true' : undefined}
        aria-label={`${key} ${title}`}
        aria-describedby={`${described}-what ${described}-who ${described}-when`}
        onClick={(event) => onOpen(event.currentTarget)}
        className="flex min-w-0 flex-1 items-start gap-2.5 rounded-xl py-2 pr-2.5 pl-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span className="relative mt-px flex size-7 shrink-0 items-center justify-center rounded-lg bg-tint text-tint-accent has-[>[data-project-icon=custom]]:bg-transparent">
          <ProjectIcon name={project?.icon ?? null} className="size-4" customClassName="size-7" />
          {unread && (
            <span
              aria-hidden
              data-unread-dot=""
              className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-brand ring-2 ring-background"
            />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                'min-w-0 flex-1 truncate text-[0.8125rem] leading-5',
                unread ? 'font-semibold' : 'text-foreground/80',
              )}
            >
              {title}
            </span>
            <time
              id={`${described}-when`}
              dateTime={row.lastEventAt}
              className="shrink-0 text-[0.6875rem] text-muted-foreground tabular-nums"
            >
              {relativeTime(row.lastEventAt, now)}
            </time>
          </span>
          <span className="flex min-w-0 items-center gap-1 text-muted-foreground text-xs leading-5">
            <span id={`${described}-what`} className="flex min-w-0 items-center gap-1">
              {to && (
                <span data-color="mint" className="flex shrink-0 text-tint-accent">
                  {to === 'mention' ? (
                    <AtSign aria-hidden className="size-3" />
                  ) : (
                    <Reply aria-hidden className="size-3" />
                  )}
                  <span className="sr-only">{to === 'mention' ? 'Mention:' : 'Reply:'}</span>
                </span>
              )}
              <span data-activity-summary="" className="min-w-0 truncate">
                {notificationSummary(row)}
              </span>
            </span>
            <span aria-hidden className="shrink-0">
              ·
            </span>
            {actor.kind === 'agent' && (
              <AgentAvatar agent={agent} className="size-3.5 shrink-0 [&_svg]:size-2" />
            )}
            <span id={`${described}-who`} className="min-w-0 shrink-[2] truncate">
              {actorName(actor)}
            </span>
            <span aria-hidden className="ml-auto shrink-0 pl-1 font-medium tabular-nums">
              {key}
            </span>
          </span>
        </span>
      </button>
      {/*
        Over the time and key at the row's end, fading in from the row's own fill: on a resting
        pointer, keyboard focus, or while its menu is open. A click's focus leaves them away.
      */}
      <div
        data-row-actions=""
        className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-0.5 rounded-r-xl bg-[linear-gradient(to_right,transparent,var(--row-fill)_1.25rem)] pr-1.5 pl-6 opacity-0 transition-opacity duration-150 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100"
      >
        <RowActions
          row={row}
          project={project}
          muted={muted}
          online={online}
          onShowOnBoard={onShowOnBoard}
          compact
        />
      </div>
    </div>
  );
}

/** Marking a row read, and its menu: showing it on its board and muting its project. */
function RowActions({
  row,
  project,
  muted,
  online,
  onShowOnBoard,
  compact = false,
}: Pick<RowProps, 'row' | 'project' | 'muted' | 'online' | 'onShowOnBoard'> & {
  compact?: boolean;
}) {
  const unread = isUnread(row);
  const key = row.latestSummary.taskKey;
  // A touch leaves focus on a row's button, and its tooltip would stay over the list.
  const tooltip = useDesktop();
  const size = compact
    ? 'size-7 rounded-md text-muted-foreground [&_svg]:size-4'
    : 'size-9 text-muted-foreground [&_svg]:size-[1.125rem]';
  return (
    <>
      {unread && (
        <IconButton
          label={`Mark ${key} read`}
          tooltip={tooltip}
          data-mark-read=""
          onClick={() => {
            try {
              markNotificationRead(row.taskId, row.lastEventAt);
            } catch {
              toast.error('Could not mark it read. Try again.');
            }
          }}
          className={size}
        >
          <Check />
        </IconButton>
      )}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <IconButton label={`More for ${key}`} tooltip={tooltip} className={size}>
            <MoreHorizontal />
          </IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            align="end"
            sideOffset={6}
            collisionPadding={12}
            className="shell-menu glass-thick z-40 min-w-56 rounded-2xl p-2"
          >
            <DropdownMenu.Item onSelect={onShowOnBoard} className={menuItem}>
              <SquareKanban aria-hidden className="size-4" />
              Show on board
            </DropdownMenu.Item>
            {project && (
              <DropdownMenu.Item
                disabled={!online}
                onSelect={() => muteProject(project, !muted)}
                className={menuItem}
              >
                <BellOff aria-hidden className="size-4" />
                {muted ? `Unmute ${project.name}` : `Mute ${project.name}`}
              </DropdownMenu.Item>
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </>
  );
}

export const menuItem =
  'flex min-h-10 cursor-pointer items-center gap-3 rounded-xl px-3 text-sm outline-none focus:bg-accent data-[disabled]:cursor-default data-[highlighted]:bg-accent data-[disabled]:opacity-50';

/**
 * Mutes (or unmutes) a project's activity for the reader, with a way to take it back. It
 * applies to what happens from now on: unread rows already here stay to be read.
 */
export function muteProject(project: Pick<Project, 'id' | 'name'>, muted: boolean) {
  setProjectMuted(project.id, muted).then(
    () => {
      if (!muted) {
        toast(`${project.name} unmuted`);
        return;
      }
      toast(`${project.name} muted`, {
        description: 'Its new activity will not notify you.',
        action: {
          label: 'Undo',
          onClick: () => {
            setProjectMuted(project.id, false).catch(() => {
              toast.error(`Could not unmute ${project.name}. Try again.`);
            });
          },
        },
      });
    },
    () => {
      toast.error(
        muted ? `Could not mute ${project.name}. Try again.` : `Could not unmute ${project.name}.`,
      );
    },
  );
}

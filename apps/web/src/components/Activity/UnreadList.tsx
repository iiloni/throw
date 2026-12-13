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
  if (shown.length === 0)
    return loading ? (
      <p role="status" className="px-6 py-10 text-center text-muted-foreground text-sm">
        Loading activity…
      </p>
    ) : (
      <EmptyState icon={CheckCheck} title="You’re all caught up">
        {projectId
          ? 'Nothing new in this project. Mentions, replies, comments and moves from others show up here.'
          : 'Mentions, replies, comments and moves from others show up here.'}
      </EmptyState>
    );
  return (
    <ul aria-label="Unread activity" className="flex flex-col gap-1.5">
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
            <UnreadRow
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
}: {
  row: TaskNotification;
  project: Project | undefined;
  task: Task | undefined;
  muted: boolean;
  open: boolean;
  online: boolean;
  now: Date;
  onOpen: (from: HTMLElement) => void;
  onShowOnBoard: () => void;
}) {
  const unread = isUnread(row);
  const to = addressed(row);
  const described = useId();
  const title = task?.title || row.latestSummary.title || 'Untitled task';
  const key = row.latestSummary.taskKey;
  const actor = row.latestActor;
  const agent = useAgent(row.workspaceId, actor.kind === 'agent' ? actor.agentId : null);
  // A touch leaves focus on a row's button, and its tooltip would stay over the list.
  const tooltip = useDesktop();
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
            className="size-9 text-muted-foreground [&_svg]:size-[1.125rem]"
          >
            <Check />
          </IconButton>
        )}
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <IconButton
              label={`More for ${key}`}
              tooltip={tooltip}
              className="size-9 text-muted-foreground [&_svg]:size-[1.125rem]"
            >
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
      </div>
    </div>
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

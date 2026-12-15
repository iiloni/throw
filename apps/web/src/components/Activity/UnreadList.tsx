import type { Project, Task, TaskNotification } from '@throw/shared';
import { BellOff, Check, CheckCheck, MoreHorizontal, SquareKanban } from 'lucide-react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import { useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { IconButton } from '@/components/IconButton/IconButton';
import { type HistoryContext, relativeTime, shortTime } from '@/components/TaskDetails/history';
import { type UnreadItems, useUnreadActivity } from '@/lib/activityFeed';
import { useLocalRowsReady, useStatuses } from '@/lib/collections';
import { useDesktop } from '@/lib/media';
import { curves } from '@/lib/motion';
import { setProjectMuted } from '@/lib/notificationSettings';
import { isUnread, markNotificationRead, unreadIn } from '@/lib/notificationsState';
import { cn } from '@/lib/utils';
import {
  Byline,
  CARD_ITEMS,
  CardHead,
  CardItems,
  COMPACT_CARD_ITEMS,
  cardButtonClass,
  cardClass,
} from './ActivityCard';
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
  /** The sidebar's narrower cards, with their actions shown on hover or focus. */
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
  const activity = useUnreadActivity(shown, workspaceId);
  const { statuses } = useStatuses();
  const context = useMemo<HistoryContext>(() => {
    const byId = new Map(statuses.map((status) => [status.id, status]));
    return { priorityNames: [], parentName: () => undefined, status: (id) => byId.get(id) };
  }, [statuses]);
  // Cards tell their changes from the log and comments, which load after the notifications
  // (`syncedLater`): drawn before them, every card would grow under the reader at once.
  const changesReady = useLocalRowsReady('tasks', 'task_activity', 'comments');
  if (shown.length === 0 || !changesReady)
    return loading || shown.length > 0 ? (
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
    <ul aria-label="Unread activity" className="flex flex-col">
      <AnimatePresence initial={false}>
        {shown.map((row, index) => (
          <motion.li
            key={row.taskId}
            // Each card above the ones after it: when one grows (its changes arrived), those
            // below slide out from under it rather than over its new end.
            style={{ zIndex: shown.length - index }}
            layout={reduced ? false : 'position'}
            exit={
              reduced
                ? { opacity: 0, transition: curves.fade }
                : { opacity: 0, height: 0, transition: curves.fold }
            }
            transition={curves.fold}
            // Spaced by its own padding, which folds away with it; the clip spares its shadow.
            className={cn(
              'relative overflow-clip [overflow-clip-margin:4px]',
              compact ? 'pb-2' : 'pb-2.5',
            )}
          >
            <UnreadCard
              row={row}
              project={projectsById.get(row.projectId)}
              task={tasks.get(row.taskId)}
              activity={activity.get(row.taskId)}
              context={context}
              compact={compact}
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

type RowProps = {
  row: TaskNotification;
  project: Project | undefined;
  task: Task | undefined;
  activity: UnreadItems | undefined;
  context: HistoryContext;
  muted: boolean;
  open: boolean;
  online: boolean;
  now: Date;
  compact: boolean;
  onOpen: (from: HTMLElement) => void;
  onShowOnBoard: () => void;
};

const NOTHING_SHOWN: UnreadItems = { items: [], total: 0 };

/**
 * A task's unread activity as a card (THR-289): its head, and what others did since it was last
 * read, a line per change and each comment quoted. A card read while it stays (the open one)
 * keeps what it told. Before the device holds the changes, the folded summary stands for them.
 *
 * Marking read and the menu sit at the head's end. In the sidebar they wait over the time until
 * a pointer rests on the card or focus reaches it, so a long list reads as a list; a touch
 * screen has no resting pointer and shows them.
 */
function UnreadCard({
  row,
  project,
  task,
  activity,
  context,
  muted,
  open,
  online,
  now,
  compact,
  onOpen,
  onShowOnBoard,
}: RowProps) {
  const unread = isUnread(row);
  const to = addressed(row);
  const described = useId();
  const title = task?.title || row.latestSummary.title || 'Untitled task';
  const key = row.latestSummary.taskKey;
  const [held, setHeld] = useState(activity ?? NOTHING_SHOWN);
  const current = activity ?? NOTHING_SHOWN;
  if (current !== held && (unread || current.total > 0)) setHeld(current);
  const told = unread || current.total > 0 ? current : held;
  const time = (
    <time
      dateTime={row.lastEventAt}
      className={cn('text-muted-foreground tabular-nums', compact ? 'text-[0.6875rem]' : 'text-xs')}
    >
      {relativeTime(row.lastEventAt, now)}
    </time>
  );
  return (
    <div
      data-activity-row={row.taskId}
      data-unread={unread ? '' : undefined}
      data-addressed={to ?? undefined}
      data-compact={compact ? '' : undefined}
      className={cardClass(open)}
    >
      <button
        type="button"
        aria-current={open ? 'true' : undefined}
        aria-label={`${key} ${title}`}
        aria-describedby={`${described}-when ${described}-what`}
        onClick={(event) => onOpen(event.currentTarget)}
        className={cardButtonClass(compact)}
      >
        <CardHead
          project={project}
          taskKey={key}
          title={title}
          unread={unread}
          addressed={to}
          compact={compact}
          trailing={<span id={`${described}-when`}>{time}</span>}
          // Room for the actions: always on the page, and on a touch screen in the sidebar.
          className={
            compact
              ? cn(unread ? 'pointer-coarse:pr-14' : 'pointer-coarse:pr-7')
              : unread
                ? 'pr-[4.25rem]'
                : 'pr-8'
          }
        />
        {told.items.length > 0 ? (
          <CardItems
            id={`${described}-what`}
            items={told.items}
            total={told.total}
            limit={compact ? COMPACT_CARD_ITEMS : CARD_ITEMS}
            context={context}
            timeOf={(at) => shortTime(at, now)}
          />
        ) : (
          <span id={`${described}-what`} className="flex min-w-0 flex-col">
            <span
              data-activity-summary=""
              className="text-[0.8125rem] text-foreground/80 leading-6"
            >
              {notificationSummary(row)}
            </span>{' '}
            <Byline
              actor={actorOf(row.latestActor)}
              workspaceId={row.workspaceId}
              when={shortTime(row.lastEventAt, now)}
              className="pt-1"
            />
          </span>
        )}
      </button>
      <div
        data-row-actions=""
        className={cn(
          'absolute flex items-center gap-0.5',
          compact
            ? // Over the time at the head's end, fading in from the card's own fill: on a resting
              // pointer, keyboard focus, or while its menu is open. A click's focus leaves them away.
              'pointer-events-none top-2 right-2 rounded-r-lg bg-[linear-gradient(to_right,transparent,var(--row-fill)_1rem)] pl-5 opacity-0 transition-opacity duration-150 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100'
            : 'top-1.5 right-1.5 sm:top-2 sm:right-2',
        )}
      >
        <RowActions
          row={row}
          project={project}
          muted={muted}
          online={online}
          onShowOnBoard={onShowOnBoard}
          compact={compact}
        />
      </div>
    </div>
  );
}

/** The folded row's latest actor, as a byline names them. */
const actorOf = (actor: TaskNotification['latestActor']) =>
  actor.kind === 'agent'
    ? { type: 'agent' as const, agentId: actor.agentId, name: actor.name }
    : { type: actor.kind, agentId: null, name: actorName(actor) };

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

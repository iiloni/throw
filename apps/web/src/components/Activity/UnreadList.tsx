import type { Project, Task, TaskNotification } from '@throw/shared';
import { BellOff, Check, CheckCheck, MoreHorizontal, SquareKanban } from 'lucide-react';
import {
  AnimatePresence,
  motion,
  useMotionValue,
  usePresence,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import { useTaskSurfaceShown } from '@/components/Board/taskTransition';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { IconButton } from '@/components/IconButton/IconButton';
import { type HistoryContext, relativeTime } from '@/components/TaskDetails/history';
import { type UnreadItems, useUnreadActivity } from '@/lib/activityFeed';
import { useLocalRowsReady, useStatuses } from '@/lib/collections';
import { useDesktop } from '@/lib/media';
import { afterPaint, animateSteady, curves, stopSteady } from '@/lib/motion';
import { setProjectMuted } from '@/lib/notificationSettings';
import { isUnread, unreadIn } from '@/lib/notificationsState';
import { cn } from '@/lib/utils';
import {
  actorsOf,
  Byline,
  CARD_ITEMS,
  CardHead,
  CardItems,
  COMPACT_CARD_ITEMS,
  cardButtonClass,
  cardClass,
} from './ActivityCard';
import { leaveOf, leaveSteps, planLeave, readRow } from './leaving';
import { SwipeRead } from './SwipeRead';
import { actorName, addressed, notificationSummary } from './summary';
import { useNow } from './useNow';

/**
 * The Unread tab (ADR 0023): one row per task with activity the reader has not seen, the latest
 * first. Opening a row reads it, as opening the task anywhere does; the open one stays in the
 * list, read, until another is opened or it is closed, so the list does not jump out from under
 * the reader. A card read leaves as a notification leaves Android's shade (`leaving.ts`,
 * THR-292); one closed on a phone waits for its task screen to settle back into it first.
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
  // The row opened stays, read, while its task is open: its read is the reader's own doing.
  const [kept, setKept] = useState<string | null>(null);
  const covered = useTaskSurfaceShown();
  useEffect(() => {
    if (kept === null) return;
    const release = () => {
      planLeave(kept);
      setKept(null);
    };
    if (openTaskId !== null) {
      if (openTaskId !== kept) release();
      return;
    }
    // Closed, it leaves once nothing covers it: on a phone the task screen settles back into
    // the card first, so the reader sees it come home before it goes.
    if (!covered) return afterPaint(release);
  }, [kept, openTaskId, covered]);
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
  // The last cards read leave before the list says it is caught up. Known after the commit
  // that emptied it: state set while rendering would have that render done again, which
  // AnimatePresence, keeping its exits in refs, can take for the exits having finished.
  const empty = shown.length === 0;
  const [leaving, setLeaving] = useState(false);
  const drewCards = useRef(false);
  const emptied = empty && drewCards.current;
  useLayoutEffect(() => {
    if (emptied) setLeaving(true);
    drewCards.current = !empty && changesReady;
  });
  if (!changesReady || (empty && !leaving && !emptied))
    return loading || !empty ? (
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
      <AnimatePresence initial={false} onExitComplete={() => setLeaving(false)}>
        {shown.map((row, index) => (
          <UnreadItem
            key={row.taskId}
            taskId={row.taskId}
            // Each card above the ones after it: when one grows (its changes arrived), those
            // below slide out from under it rather than over its new end.
            zIndex={shown.length - index}
            reduced={!!reduced}
            compact={compact}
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
                if (kept !== null && kept !== row.taskId) planLeave(kept);
                setKept(row.taskId);
                onOpen(row, from);
              }}
              onShowOnBoard={() => onShowOnBoard(row)}
            />
          </UnreadItem>
        ))}
      </AnimatePresence>
    </ul>
  );
}

/**
 * A card's place in the list. It leaves as `leaving.ts` planned when the card's row goes, by
 * painted frames, and then lets AnimatePresence remove it.
 */
function UnreadItem({
  taskId,
  zIndex,
  reduced,
  compact,
  children,
}: {
  taskId: string;
  zIndex: number;
  reduced: boolean;
  compact: boolean;
  children: ReactNode;
}) {
  const [isPresent, safeToRemove] = usePresence();
  const remove = useRef(safeToRemove);
  remove.current = safeToRemove;
  const item = useRef<HTMLLIElement>(null);
  const slide = useMotionValue(0);
  const fade = useMotionValue(0);
  const close = useMotionValue(0);
  // What it slides and folds from, measured as it starts to leave.
  const from = useRef({ direction: 1, height: 0 });
  const x = useTransform(slide, (s) => (s === 0 ? 0 : `${s * from.current.direction * 105}%`));
  const opacity = useTransform(fade, (f) => 1 - f);
  const height = useTransform(close, (c) => (c === 0 ? 'auto' : (1 - c) * from.current.height));

  useEffect(() => {
    const values = [slide, fade, close];
    if (isPresent) {
      // Back before it had gone (read elsewhere, then unread again): it stands where it was.
      for (const value of values) {
        stopSteady(value);
        value.jump(0);
      }
      return;
    }
    const steps = leaveSteps(leaveOf(taskId), reduced);
    from.current = { direction: steps.direction, height: item.current?.offsetHeight ?? 0 };
    const runs = [animateSteady(fade, 1, steps.fade.curve, steps.fade.delayMs)];
    if (steps.slide) runs.push(animateSteady(slide, 1, steps.slide.curve, steps.slide.delayMs));
    if (steps.close) runs.push(animateSteady(close, 1, steps.close.curve, steps.close.delayMs));
    let stopped = false;
    void Promise.all(runs).then(() => {
      if (!stopped) remove.current?.();
    });
    return () => {
      stopped = true;
      for (const value of values) stopSteady(value);
    };
  }, [isPresent, taskId, reduced, slide, fade, close]);

  return (
    <motion.li
      ref={item}
      style={{ zIndex, x, opacity, height }}
      layout={reduced ? false : 'position'}
      transition={curves.fold}
      inert={!isPresent}
      // The clip spares its shadow, and folds its spacing away with it.
      className="relative overflow-clip [overflow-clip-margin:4px]"
    >
      <div className={compact ? 'pb-2' : 'pb-2.5'}>{children}</div>
    </motion.li>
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
    <SwipeRead enabled={unread} onRead={(direction) => read(row, { direction, swiped: true })}>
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
              foot={<Byline actors={actorsOf(told.items)} workspaceId={row.workspaceId} />}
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
                actors={[actorOf(row.latestActor)]}
                workspaceId={row.workspaceId}
                className="pl-0"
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
    </SwipeRead>
  );
}

/** Reads a row, its card leaving as `leave` says; tells the reader when it could not. */
function read(row: TaskNotification, leave?: Parameters<typeof readRow>[1]) {
  try {
    readRow(row, leave);
  } catch (error) {
    toast.error('Could not mark it read. Try again.');
    throw error;
  }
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
              read(row);
            } catch {
              // Told already.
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

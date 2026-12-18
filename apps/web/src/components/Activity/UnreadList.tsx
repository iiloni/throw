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
import {
  type ActivityGrouping,
  type UnreadCardGroup,
  type UnreadItems,
  unreadCards,
  useUnreadActivity,
} from '@/lib/activityFeed';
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
  originOf,
} from './ActivityCard';
import { leaveOf, leaveSteps, planLeave, readRow } from './leaving';
import { SwipeRead } from './SwipeRead';
import { actorName, addressed, notificationSummary } from './summary';
import { useNow } from './useNow';

/**
 * The Unread tab (ADR 0023): the activity the reader has not seen, the latest first, as cards
 * (THR-292): by time, one hand's burst on a task to a card, as All folds it; by task, one card per
 * task. Opening a card reads its task, as opening the task anywhere does; the open task's cards
 * stay in the list, read, until another is opened or it is closed, so the list does not jump out
 * from under the reader. Cards read leave as a notification leaves Android's shade
 * (`leaving.ts`); one closed on a phone waits for its task screen to settle back into it first.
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
  grouping = 'time',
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
  grouping?: ActivityGrouping;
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
  // A task read while its cards stay (the open one) keeps telling what it told.
  const heldActivity = useRef(new Map<string, UnreadItems>());
  const drawnKeys = useRef(new Set<string>());
  const aliases = useRef(new Map<string, string>());
  const cards = useMemo(() => {
    const told = new Map<string, UnreadItems>();
    for (const row of shown) {
      const current = activity.get(row.taskId);
      const held = heldActivity.current.get(row.taskId);
      // Once read, it keeps what it told: the read can land a moment before its last change's
      // time, which would otherwise tell that change alone on a card drawn anew.
      if (current && (isUnread(row) || (!held && current.total > 0))) {
        heldActivity.current.set(row.taskId, current);
        told.set(row.taskId, current);
      } else if (held) told.set(row.taskId, held);
    }
    return steadyKeys(unreadCards(shown, told, grouping), drawnKeys.current, aliases.current);
  }, [shown, activity, grouping]);
  // The tasks the list draws cards for now: a card going while its task stays was only drawn
  // anew (its changes arrived, or the grouping changed), and goes at once.
  const drawnTasks = useRef(new Set<string>());
  useLayoutEffect(() => {
    drawnTasks.current = new Set(cards.map((card) => card.row.taskId));
    drawnKeys.current = new Set(cards.map((card) => card.key));
  }, [cards]);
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
        {cards.map((card, index) => {
          const { row } = card;
          return (
            <UnreadItem
              key={card.key}
              card={card.key}
              taskId={row.taskId}
              index={index}
              redrawn={() => drawnTasks.current.has(row.taskId)}
              // Each card above the ones after it: when one grows (its changes arrived), those
              // below slide out from under it rather than over its new end.
              zIndex={cards.length - index}
              reduced={!!reduced}
              compact={compact}
            >
              <UnreadCard
                card={card}
                project={projectsById.get(row.projectId)}
                task={tasks.get(row.taskId)}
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
          );
        })}
      </AnimatePresence>
    </ul>
  );
}

/**
 * Keeps a card on screen the same card when what it tells is drawn anew: a task's one card (its
 * folded summary, or the whole task by task) goes on as the newest of its cards by time, rather
 * than a new card replacing it, which would close a menu open on it. `aliases` remembers each
 * card taken over for as long as the list stands.
 */
function steadyKeys<Card extends UnreadCardGroup<TaskNotification>>(
  cards: Card[],
  drawn: ReadonlySet<string>,
  aliases: Map<string, string>,
): Card[] {
  const keyed = cards.map((card) => {
    const alias = aliases.get(card.key);
    return alias ? { ...card, key: alias } : card;
  });
  const taken = new Set(keyed.map((card) => card.key));
  return keyed.map((card) => {
    const { taskId } = card.row;
    if (!card.lead || taken.has(taskId) || !drawn.has(taskId) || drawn.has(card.key)) return card;
    aliases.set(card.key, taskId);
    taken.add(taskId);
    return { ...card, key: taskId };
  });
}

/**
 * A card's place in the list. It leaves as `leaving.ts` planned when the card's row goes, by
 * painted frames, and then lets AnimatePresence remove it.
 */
function UnreadItem({
  card,
  taskId,
  index,
  redrawn,
  zIndex,
  reduced,
  compact,
  children,
}: {
  card: string;
  taskId: string;
  /** Where it stands in the list, which a staggered exit waits by. */
  index: number;
  /** Whether its task still has cards, read as it goes. */
  redrawn: () => boolean;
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

  // Its plan and place are read as its exit begins; a later render does not restart it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: see above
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
    if (redrawn()) {
      remove.current?.();
      return;
    }
    const steps = leaveSteps(leaveOf(taskId), { card, index }, reduced);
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
  }, [isPresent, slide, fade, close]);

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
  context: HistoryContext;
  muted: boolean;
  open: boolean;
  online: boolean;
  now: Date;
  compact: boolean;
  onOpen: (from: HTMLElement) => void;
  onShowOnBoard: () => void;
};

/**
 * Unread activity of a task as a card (THR-289): its head, and what others did since it was last
 * read, a line per change and each comment quoted, signed once at its foot (THR-292). Before the
 * device holds the changes, the folded summary stands for them.
 *
 * Marking read and the menu sit at the head's end. In the sidebar they wait over the time until
 * a pointer rests on the card or focus reaches it, so a long list reads as a list; a touch
 * screen has no resting pointer and shows them.
 */
function UnreadCard({
  card,
  project,
  task,
  context,
  muted,
  open,
  online,
  now,
  compact,
  onOpen,
  onShowOnBoard,
}: Omit<RowProps, 'row'> & { card: UnreadCardGroup<TaskNotification> }) {
  const { row } = card;
  const unread = isUnread(row);
  const to = card.lead ? addressed(row) : null;
  const described = useId();
  const title = task?.title || row.latestSummary.title || 'Untitled task';
  const key = row.latestSummary.taskKey;
  const time = <time dateTime={card.at}>{relativeTime(card.at, now)}</time>;
  return (
    <SwipeRead
      enabled={unread}
      onRead={(direction) => read(row, { direction, swipedCard: card.key })}
    >
      <div
        data-activity-row={row.taskId}
        data-activity-card-key={card.key}
        // A phone's task screen grows out of the card and crossfades back into it, having no
        // board card's face to become.
        data-task-origin={row.taskId}
        data-task-blend=""
        data-unread={unread ? '' : undefined}
        data-addressed={to ?? undefined}
        data-compact={compact ? '' : undefined}
        className={cardClass(open)}
      >
        <button
          type="button"
          aria-current={open ? 'true' : undefined}
          aria-label={`${key} ${title}`}
          aria-describedby={`${described}-what`}
          onClick={(event) => onOpen(originOf(event.currentTarget))}
          className={cardButtonClass(compact)}
        >
          <CardHead
            project={project}
            taskKey={key}
            title={title}
            unread={unread}
            addressed={to}
            compact={compact}
            // Room for the actions on a touch screen, where they always show. A mouse's float
            // over the title's end, so it runs to the card's.
            className={
              compact
                ? cn(unread ? 'pointer-coarse:pr-14' : 'pointer-coarse:pr-7')
                : unread
                  ? 'pointer-coarse:pr-[4.25rem]'
                  : 'pointer-coarse:pr-8'
            }
          />
          {card.items.length > 0 ? (
            <CardItems
              id={`${described}-what`}
              items={card.items}
              total={card.total}
              limit={compact ? COMPACT_CARD_ITEMS : CARD_ITEMS}
              context={context}
              foot={
                <Byline actors={actorsOf(card.items)} workspaceId={row.workspaceId} when={time} />
              }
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
                when={time}
                className="pl-0"
              />
            </span>
          )}
        </button>
        <div
          data-row-actions=""
          className={cn(
            // For a mouse, a glass pill over the title's end, fading in on a resting pointer,
            // keyboard focus, or while its menu is open (a click's focus leaves it away). A touch
            // screen has no hover: there they always show, in the room the head keeps for them.
            'pointer-events-none absolute flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover/row:pointer-events-auto group-hover/row:opacity-100 group-has-[:focus-visible]/row:pointer-events-auto group-has-[:focus-visible]/row:opacity-100 has-[[data-state=open]]:pointer-events-auto has-[[data-state=open]]:opacity-100',
            'pointer-fine:glass pointer-fine:rounded-full pointer-fine:p-0.5 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100',
            compact ? 'top-1.5 right-1.5' : 'top-1.5 right-1.5 sm:top-2 sm:right-2',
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
    ? 'size-7 rounded-full text-muted-foreground [&_svg]:size-4'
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

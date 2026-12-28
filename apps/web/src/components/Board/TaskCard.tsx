import { type Reminder, sizeLabel } from '@throw/shared';
import { Ban, Bell, BellRing, Check, CornerDownRight, MessageCircle } from 'lucide-react';
import {
  animate,
  cancelFrame,
  frame,
  motion,
  useMotionValue,
  useReducedMotion,
} from 'motion/react';
import {
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Hint } from '@/components/Hint/Hint';
import { GithubPullMark } from '@/components/TaskGithubLinks/GithubPullMark';
import { TaskTags } from '@/components/TaskTags/TaskTags';
import { useHour12 } from '@/lib/clock';
import { haptics } from '@/lib/haptics';
import { isDesktop } from '@/lib/media';
import { afterPaint, animateSteadySpring, springs, stopSteady } from '@/lib/motion';
import { isReminderPast, reminderLabel, useReminderClock } from '@/lib/reminderFormat';
import { cn } from '@/lib/utils';
import { CARD_HELP_ID } from './BoardAnnouncer';
import {
  blockedHint,
  blockedLabel,
  cancelBlockerSpotlight,
  consumeBlockerHoldClick,
  type TaskBlocker,
  useCardSpotlightRole,
  useSpotlightActiveFor,
  useSpotlightSync,
  useTaskBlockers,
} from './blockers';
import { ARROW_DIRECTIONS, focusNextCard } from './cardFocus';
import { carryAcross, carryVertically, pickUp, putBack, setDown } from './carry';
import { commentMarkLabel, type TaskCommentCount, useTaskComments } from './comments';
import { consumeDragClick, drag, isPrimed, pressCard } from './drag';
import { useTaskPullRequests } from './githubLinks';
import { PriorityGlyph, StatusGlyph } from './glyphs';
import {
  identifier,
  type Project,
  priorityName,
  projectOf,
  statusById,
  subtasksAlone,
  subtasksOf,
  type Task,
  taskColor,
} from './model';
import { useTaskReminderMark } from './reminders';
import { SubtaskUnderlay } from './SubtaskUnderlay';
import { board, current, toggleSelected, update, useBoardSettings } from './state';
import { useTaskCardHidden, useTaskCardLanding } from './taskTransition';
import { holdHandlers, lingerHandlers, useBlockerHold } from './useBlockerHold';

const noBlockers: readonly TaskBlocker[] = [];

type Props = {
  task: Task;
  /** Name the status on the card, where the column does not. */
  showStatus?: boolean;
  /** The copy that follows the pointer during a drag. */
  overlay?: boolean;
  className?: string;
  onOpen?: (origin?: HTMLElement | null) => void;
  statusControl?: ReactNode;
};

/** Room a revealing underlay's clip leaves beside and below it, for its shadow and rings. */
const CLIP_SPARE = '48px';

/**
 * Slides a card's subtask underlay out from behind it, or back in, as its task screen leaves or
 * lands: it is hidden only once tucked away. An open list is taller than its card, so it moves
 * behind the card and is clipped at the card's bottom edge (less the tuck under its corners)
 * rather than rising above its top: it is drawn out of, and gathered into, the card's foot.
 */
function useUnderlayTuck(hidden: boolean, reduced: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const y = useMotionValue(0);
  const [stowed, setStowed] = useState(hidden);
  const stowedNow = useRef(hidden);
  const was = useRef(hidden);
  const release = useRef(() => {});
  useLayoutEffect(
    () => () => {
      release.current();
      stopSteady(y);
      y.stop();
    },
    [y],
  );
  useLayoutEffect(() => {
    const wrapper = ref.current;
    if (was.current === hidden) return;
    was.current = hidden;
    release.current();
    const stow = (value: boolean) => {
      stowedNow.current = value;
      setStowed(value);
    };
    if (!wrapper || reduced) {
      y.jump(0);
      wrapper?.style.removeProperty('clip-path');
      stow(hidden);
      return;
    }
    // The wrapper holds only the strip below the card; the underlay's top already tucks under.
    const tuck = Math.max(0, -((wrapper.firstElementChild as HTMLElement | null)?.offsetTop ?? 0));
    const clip = () => {
      const top = -y.get() - tuck;
      wrapper.style.clipPath = `polygon(-${CLIP_SPARE} ${top}px, calc(100% + ${CLIP_SPARE}) ${top}px, calc(100% + ${CLIP_SPARE}) calc(100% + ${CLIP_SPARE}), -${CLIP_SPARE} calc(100% + ${CLIP_SPARE}))`;
    };
    // From behind the card when it was put away; one still being gathered up turns back.
    if (!hidden && stowedNow.current) y.jump(-wrapper.offsetHeight);
    if (!hidden) stow(false);
    clip();
    // Drawn with the transform it undoes. Stopping a spring moves its value on outside Motion's
    // frame, where a clip set at once would be painted a frame ahead of the transform.
    const unsubscribe = y.on('change', () => frame.render(clip));
    let current = true;
    let cancel = () => {};
    release.current = () => {
      current = false;
      cancel();
      unsubscribe();
      cancelFrame(clip);
    };
    const settle = () => {
      if (!current) return;
      release.current();
      release.current = () => {};
      wrapper.style.removeProperty('clip-path');
      if (hidden) stow(true);
    };
    if (hidden) {
      // The task's screen mounts in this same long frame, which a spring timed by the clock
      // would skip to its end: it starts after paint with the screen's own growth, by frames.
      cancel = afterPaint(() => {
        cancel = () => stopSteady(y);
        void animateSteadySpring(y, -wrapper.offsetHeight, springs.smooth).then(settle);
      });
    } else {
      stopSteady(y);
      void animate(y, 0, springs.smooth).then(settle);
    }
  }, [hidden, reduced, y]);
  return { ref, y, stowed };
}

function closedAgo(closedAt: number) {
  const days = Math.max(0, Math.round((Date.now() - closedAt) / 86_400_000));
  return days === 0 ? 'today' : days === 1 ? 'yesterday' : `${days}d ago`;
}

/** A card's status control: its tap target reaches beyond the line without growing it much. */
export const CARD_STATUS_CONTROL = '-my-2 flex min-h-10 min-w-0 items-center gap-1 rounded-lg px-1';

/**
 * A subtask card's parent, named in its footer: with subtasks as cards an open parent leaves
 * the columns (`parentsAside`), and a subtask standing alone (`subtasksAlone`) is apart from its
 * closed parent, so this is where the card says what it belongs to and how to reach it. On a board card it opens the parent, dissolving out of the pill as a relation row's
 * task does, or in a selection adds or removes the card as tapping it would.
 */
function ParentMark({
  project,
  task,
  parent,
  link,
}: {
  project: Project;
  task: Task;
  parent: Task;
  link: boolean;
}) {
  const key = identifier(project, parent);
  const name = parent.title || 'Untitled task';
  const label = `Subtask of ${key ? `${key} ` : ''}${name}`;
  const body = (
    <>
      <CornerDownRight aria-hidden className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{name}</span>
    </>
  );
  const pill = 'flex min-w-0 max-w-[60%] items-center gap-1 rounded-md bg-foreground/[0.06] px-1.5';
  if (!link)
    return (
      <span role="img" aria-label={label} data-parent-mark="" className={pill}>
        {body}
      </span>
    );
  return (
    <Hint label={`Open ${key ?? 'parent'} · ${name}`}>
      <button
        type="button"
        tabIndex={-1}
        aria-label={`${label}. Open parent`}
        data-parent-mark=""
        data-no-drag=""
        data-task-origin={parent.id}
        onClick={(event) => {
          event.stopPropagation();
          cancelBlockerSpotlight();
          if (board.get().selection.length > 0) {
            haptics.selection();
            toggleSelected(task.id);
            return;
          }
          haptics.selection();
          update({ openTaskId: parent.id }, event.currentTarget);
        }}
        className={cn(
          pill,
          // The tap target reaches past the footer line without growing it.
          'relative cursor-pointer outline-none transition-colors before:absolute before:-inset-x-1 before:-inset-y-2.5 hover:bg-foreground/[0.1] hover:text-foreground/80 focus-visible:ring-2 focus-visible:ring-ring/60',
        )}
      >
        {body}
      </button>
    </Hint>
  );
}

/**
 * A card's comment count, as quiet as its identifier: shown only once there is a comment, and
 * no wider for being unread. Comments from others, or from an agent, since the task's comments
 * were last read on this device fill the bubble in the brand's jade.
 */
export function CommentMark({ count, hint }: { count: TaskCommentCount; hint: boolean }) {
  const unread = count.unread > 0;
  const label = commentMarkLabel(count);
  const mark = (
    <span
      role="img"
      aria-label={label}
      data-comment-mark={unread ? 'unread' : 'read'}
      data-color={unread ? 'mint' : undefined}
      className={cn(
        '-m-1 flex shrink-0 items-center gap-0.5 rounded-md p-1 font-medium tabular-nums',
        unread && 'text-tint-accent',
      )}
    >
      <MessageCircle
        aria-hidden
        className="size-3 shrink-0"
        fill={unread ? 'currentColor' : 'none'}
      />
      <span aria-hidden>{count.total}</span>
    </span>
  );
  return hint ? <Hint label={label.charAt(0).toUpperCase() + label.slice(1)}>{mark}</Hint> : mark;
}

/**
 * The signed-in user's reminder on a card (ADR 0021): a bell, as quiet as the identifier, while
 * it still has a time to ring. A past one leaves the card; the task itself still shows it.
 */
export function ReminderMark({ reminder, hint }: { reminder: Reminder; hint: boolean }) {
  // Redraws as the clock and the clock setting move on: a passed reminder leaves the card.
  useReminderClock();
  useHour12();
  if (isReminderPast(reminder)) return null;
  const label = reminderLabel(reminder);
  const Icon = reminder.recurrence ? BellRing : Bell;
  const mark = (
    <span
      role="img"
      aria-label={label}
      data-reminder-mark=""
      className="-m-1 flex shrink-0 items-center rounded-md p-1"
    >
      <Icon aria-hidden className="size-3 shrink-0" />
    </span>
  );
  return hint ? <Hint label={label}>{mark}</Hint> : mark;
}

/** What a card says: the title, then one quiet line of everything else. */
export function TaskCardFace({
  project,
  task,
  showStatus,
  statusControl,
  statusAsControl = false,
  spotlight = false,
  spotlightOwner,
  links = false,
  parentMark = 'static',
}: {
  project: Project;
  task: Task;
  showStatus?: boolean;
  statusControl?: ReactNode;
  /** Lays the status out as `statusControl` would, for a copy of a card that has one. */
  statusAsControl?: boolean;
  /** True for interactive board cards that can trigger the blocker spotlight on linger. */
  spotlight?: boolean;
  /**
   * The card the spotlight keeps undimmed when this face is not on a board card of its own: a
   * subtask listed in its parent's pane names the parent, whose card is beside it on the board.
   */
  spotlightOwner?: string;
  /** True where the pull request mark can link and preview: not on a copy of a card. */
  links?: boolean;
  /**
   * A subtask's parent: a pill that opens it on a board card (`link`), drawn alone on a copy of
   * one (`static`), or left out where the parent is already in view, as in its own pane.
   */
  parentMark?: 'link' | 'static' | 'none';
}) {
  const settings = useBoardSettings();
  const state = board.use();
  const status = statusById(project, task.statusId);
  const blockers = useTaskBlockers(task.id);
  const blocked = blockers.length > 0 && task.closedAt === null;
  const pulls = useTaskPullRequests(task.id);
  const comments = useTaskComments(task.id);
  const reminder = useTaskReminderMark(task.id);
  const spotlightActive = useSpotlightActiveFor(task.id, spotlight);
  const scope = useMemo(
    () => (spotlightOwner ? { owner: spotlightOwner, blocked: [task.id] } : undefined),
    [spotlightOwner, task.id],
  );
  const hold = useBlockerHold(task.id, blockers, scope);
  const parent = task.parentId
    ? current(state).tasks.find((item) => item.id === task.parentId)
    : undefined;

  // Keep a pending or active spotlight accurate if synced blockers change or the card unmounts.
  useSpotlightSync(task.id, blocked ? blockers : noBlockers, spotlight, scope);

  const hintLabel = blocked ? blockedHint(blockers, project) : '';

  return (
    <div className="px-4 pt-3.5 pb-3" {...(spotlight && blocked ? holdHandlers(hold) : {})}>
      <p className="line-clamp-4 font-medium text-[0.9375rem] leading-snug [overflow-wrap:anywhere] max-md:text-base">
        {task.title || 'Untitled task'}
      </p>
      {/*
        As on Catch's cards: the primary tag first and bolder, each in its root's color. The
        workspace board colors cards by project, and so leaves tag colors out (spec).
      */}
      <TaskTags
        tags={projectOf(project, task).tags}
        primaryTagId={task.primaryTagId}
        secondaryTagIds={task.secondaryTagIds}
        card
        colored={!project.members}
        className="mt-2.5"
      />
      <div className="mt-3 flex min-h-5 items-center gap-2.5 text-foreground/55 text-xs max-md:text-[0.8125rem]">
        <span className="shrink-0 font-medium tabular-nums">
          {identifier(project, task) ?? 'Pending'}
        </span>
        {blocked && (
          <Hint label={hintLabel}>
            <span
              ref={hold.badge}
              role="img"
              data-blocked=""
              data-spotlight-trigger={spotlightActive ? 'active' : undefined}
              aria-label={blockedLabel(blockers)}
              {...(spotlight ? lingerHandlers(task.id, blockers, scope) : {})}
              className={cn(
                '-m-1 flex shrink-0 items-center rounded-md p-1 text-destructive/80 transition-colors',
                spotlightActive && 'bg-destructive/15 text-destructive',
              )}
            >
              <Ban aria-hidden className="size-3" />
            </span>
          </Hint>
        )}
        {pulls.length > 0 && <GithubPullMark pulls={pulls} interactive={links} />}
        {comments && comments.total > 0 && <CommentMark count={comments} hint={links} />}
        {reminder && <ReminderMark reminder={reminder} hint={links} />}
        {parent && parentMark !== 'none' && (
          <ParentMark project={project} task={task} parent={parent} link={parentMark === 'link'} />
        )}
        <span className="flex-1" />
        {statusControl ??
          (showStatus && status && (
            <span
              className={statusAsControl ? CARD_STATUS_CONTROL : 'flex min-w-0 items-center gap-1'}
            >
              <StatusGlyph category={status.category} color={status.color} className="size-3" />
              <span className="truncate">{status.name}</span>
            </span>
          ))}
        {task.closedAt !== null && !state.actions && (
          <span className="shrink-0">{closedAgo(task.closedAt)}</span>
        )}
        {settings.cardSize && task.size !== null && (
          <span className="shrink-0 rounded-md bg-foreground/[0.06] px-1.5 font-medium">
            <span className="sr-only">Size </span>
            {sizeLabel(task.size)}
          </span>
        )}
        {settings.cardPriority && task.closedAt === null && (
          <PriorityGlyph
            priority={task.priority}
            name={priorityName(projectOf(project, task), task.priority)}
          />
        )}
      </div>
    </div>
  );
}

export function TaskCard({
  task,
  showStatus,
  overlay = false,
  className,
  onOpen,
  statusControl,
}: Props) {
  const state = board.use();
  const dragState = drag.use();
  const reduced = useReducedMotion();
  const data = current(state);
  const { project, tasks } = data;
  const color = taskColor(project, task);
  // A subtask standing as a card of its own is shown there, not here as well.
  const subtasks = state.subtasksAsCards
    ? []
    : subtasksOf(tasks, task.id).filter((subtask) => !subtasksAlone(data).has(subtask.id));
  const selected = !onOpen && state.selection.includes(task.id);
  const carried = state.carrying?.taskId === task.id;
  const open = state.openTaskId === task.id;
  const spotlightEnabled = !overlay && !onOpen;
  const spotlightRole = useCardSpotlightRole(task.id, state.subtasksAsCards, spotlightEnabled);
  const lifted = useTaskCardHidden(task.id);
  // As in Catch, a task shrinking back into its card lands without the underlay, which slides
  // out from behind the card as the task settles, as if the card were setting it down. Opening,
  // the card gathers it up the same way before it is hidden, rather than dropping it at once.
  const settling = useTaskCardLanding(task.id);
  const underlayHidden = lifted && !settling;
  const underlay = useUnderlayTuck(underlayHidden, !!reduced);
  // The real card waits unseen while its copy flies home.
  const landing = !overlay && dragState?.phase === 'landing' && dragState.ids.includes(task.id);
  // Where a list cannot close up around a held card, its place stays, faded.
  const away = !overlay && dragState?.phase === 'dragging' && dragState.ids.includes(task.id);
  // A held card over this one's middle: a drop makes it a subtask here.
  const nestTarget = !overlay && dragState?.phase === 'dragging' && dragState.nest === task.id;
  const ref = useRef<HTMLElement>(null);
  /** The pointer that last pressed the card, which tells a right click from a held finger. */
  const pressedBy = useRef<string | null>(null);

  // A carried card is remounted when it changes column; focus has to follow it.
  useEffect(() => {
    if (carried && document.activeElement !== ref.current) ref.current?.focus();
  });

  function onClick(event: MouseEvent<HTMLElement>) {
    if (overlay || consumeDragClick() || consumeBlockerHoldClick()) return;
    // Portalled status choices bubble through React, but are not a click on this card.
    if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
    if (event.target instanceof Element && event.target.closest('[data-no-drag]')) return;
    cancelBlockerSpotlight();
    if (onOpen) {
      onOpen(ref.current);
      return;
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || state.selection.length > 0) {
      haptics.selection();
      toggleSelected(task.id);
    } else {
      update({ openTaskId: open ? null : task.id }, ref.current);
    }
  }

  /**
   * As in Catch, a right click is the mouse's long press: it selects the card, or lets it go,
   * in place of the browser's menu. A held finger also asks for a menu, which its long press
   * has already answered; a field inside the card keeps its own menu.
   */
  function onContextMenu(event: MouseEvent<HTMLElement>) {
    if (dragState || isPrimed()) {
      event.preventDefault();
      return;
    }
    if (pressedBy.current === 'touch' || pressedBy.current === 'pen') return;
    if (event.target instanceof Node && !event.currentTarget.contains(event.target)) return;
    if (
      event.target instanceof Element &&
      event.target.closest('input, textarea, select, [contenteditable="true"], [data-no-drag]')
    )
      return;
    event.preventDefault();
    haptics.selection();
    toggleSelected(task.id);
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget) return;
    if (onOpen && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      onOpen(ref.current);
      return;
    }
    const arrows: Record<string, () => void> = {
      ArrowUp: () => carryVertically(-1),
      ArrowDown: () => carryVertically(1),
      ArrowLeft: () => carryAcross(-1),
      ArrowRight: () => carryAcross(1),
    };
    if (event.key === ' ') {
      event.preventDefault();
      if (carried) setDown();
      else pickUp(task.id);
    } else if (carried && event.key in arrows) {
      event.preventDefault();
      arrows[event.key]!();
    } else if (
      !carried &&
      event.key in ARROW_DIRECTIONS &&
      !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) &&
      // A phone pages its columns, so its arrows stay in the column on screen.
      (isDesktop() || event.key === 'ArrowUp' || event.key === 'ArrowDown')
    ) {
      // Unheld, the arrows walk the board to the card they point at.
      if (focusNextCard(event.currentTarget, ARROW_DIRECTIONS[event.key]!)) event.preventDefault();
    } else if (carried && event.key === 'Escape') {
      event.preventDefault();
      putBack();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (carried) setDown();
      else update({ openTaskId: task.id }, ref.current);
    }
  }

  const card = (
    <motion.article
      ref={ref}
      data-card-id={task.id}
      data-card-root={subtasks.length === 0 ? '' : undefined}
      data-show-status={showStatus ? '' : undefined}
      data-status-control={statusControl ? '' : undefined}
      data-overlay={overlay ? '' : undefined}
      data-nest-target={nestTarget ? '' : undefined}
      data-color={color ?? undefined}
      data-spotlight={spotlightRole !== 'none' ? spotlightRole : undefined}
      data-spotlight-instant={reduced ? '' : undefined}
      tabIndex={overlay ? -1 : 0}
      aria-label={`${identifier(project, task) ?? 'Pending'} ${task.title || 'Untitled task'}`}
      aria-roledescription="Task card"
      aria-describedby={overlay || onOpen ? undefined : CARD_HELP_ID}
      aria-current={open ? 'true' : undefined}
      onPointerDown={
        overlay || onOpen
          ? undefined
          : (event) => {
              pressedBy.current = event.pointerType;
              pressCard(event, task.id);
            }
      }
      onClick={onClick}
      onKeyDown={overlay ? undefined : onKeyDown}
      onContextMenu={overlay || onOpen ? undefined : onContextMenu}
      whileTap={overlay || carried ? undefined : { scale: 0.97 }}
      animate={{ scale: carried || nestTarget ? 1.03 : 1 }}
      transition={springs.snappy}
      className={cn(
        'board-card group relative flex cursor-pointer select-none flex-col rounded-2xl border border-transparent text-card-foreground outline-none [-webkit-touch-callout:none]',
        'shadow-[0_1px_2px_oklch(0_0_0/0.06)] hover:shadow-md focus-visible:ring-[3px] focus-visible:ring-ring/60',
        color ? 'bg-tint' : 'border-border bg-card',
        open && 'ring-2 ring-brand ring-inset',
        (carried || overlay) && 'shadow-xl hover:shadow-xl',
        (carried || nestTarget) && 'ring-2 ring-brand',
        (landing || lifted) && 'invisible',
        away && 'opacity-30',
        className,
      )}
    >
      <TaskCardFace
        project={project}
        task={task}
        showStatus={showStatus}
        statusControl={statusControl}
        spotlight={!overlay}
        spotlightOwner={onOpen ? (task.parentId ?? undefined) : undefined}
        links={!overlay}
        parentMark={onOpen ? 'none' : overlay ? 'static' : 'link'}
      />
      <motion.span
        aria-hidden
        className="-inset-px pointer-events-none absolute rounded-2xl border-2 border-foreground"
        initial={false}
        animate={{ opacity: selected ? 1 : 0 }}
        transition={{ duration: 0.15 }}
      />
      {selected && (
        <motion.span
          aria-hidden
          initial={{ scale: 0.4, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={springs.snappy}
          className="-top-1.5 -right-1.5 absolute flex size-5 items-center justify-center rounded-full bg-foreground text-background"
        >
          <Check className="size-3" strokeWidth={3} />
        </motion.span>
      )}
    </motion.article>
  );

  if (subtasks.length === 0) return card;
  return (
    // Isolated so the underlay can sit behind the card without going behind the page.
    <div
      data-card-root=""
      data-color={color ?? undefined}
      data-spotlight-group={
        spotlightRole === 'dimmed' ? 'dimmed' : spotlightRole !== 'none' ? 'active' : undefined
      }
      data-spotlight-instant={reduced ? '' : undefined}
      className={cn('board-card-group isolate flex min-w-0 flex-col', landing && 'invisible')}
    >
      {card}
      <motion.div
        ref={underlay.ref}
        className={cn('-z-10 relative flex flex-col', underlay.stowed && 'invisible')}
        style={{ y: underlay.y }}
      >
        <SubtaskUnderlay parent={task} subtasks={subtasks} inert={overlay} />
      </motion.div>
    </div>
  );
}

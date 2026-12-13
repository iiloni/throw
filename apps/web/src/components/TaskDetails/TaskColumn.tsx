import {
  type MotionValue,
  motion,
  useIsPresent,
  useMotionValue,
  useReducedMotion,
  useTransform,
} from 'motion/react';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { afterPaint, animateSteadySpring, springs, stopSteady } from '@/lib/motion';
import { useMotionCheck } from '@/lib/useMotionCheck';
import {
  activitySpace,
  activityWidth,
  type ColumnSource,
  columnChangeLoaded,
  columnFits,
  columnOpacity,
  columnProgress,
  columnSpace,
  foldHeight,
  sideReplyLayout,
  workspaceFits,
  workspaceMaxWidth,
} from './taskColumn';

/**
 * Springs `value` to `target` by painted frames, or sets it at once when `animate` is off. A
 * change of target mid-way continues from where the value is. The spring starts once the
 * frame that changed the layout has been drawn, so that work is not taken out of its time.
 * Held, the value stays where it is.
 */
function useSteadyTarget(
  value: MotionValue<number>,
  target: number,
  animate: boolean,
  held: boolean,
) {
  useEffect(() => {
    if (held) {
      stopSteady(value);
      return;
    }
    if (!animate) {
      stopSteady(value);
      value.jump(target);
      return;
    }
    if (value.get() === target) return;
    const cancel = afterPaint(() => {
      void animateSteadySpring(value, target, springs.pane);
    });
    return () => {
      cancel();
      stopSteady(value);
    };
  }, [value, target, animate, held]);
}

/**
 * Whether a comment is being written in a pane of its own beside the thread (THR-254), and how
 * far its layout has got there: the column steps aside for it and the card narrows.
 */
export type SideReply = { on: boolean; progress: MotionValue<number> };

/**
 * Springs the layout of a comment written beside the thread in or out, as the column's and the
 * workspace's are: by painted frames on `springs.pane`, at once with reduced motion.
 */
export function useSideReply(on: boolean): SideReply {
  const reduced = useReducedMotion() ?? false;
  const leaving = !useIsPresent();
  const progress = useMotionValue(on ? 1 : 0);
  useSteadyTarget(progress, on ? 1 : 0, !reduced, leaving);
  return { on, progress };
}

export type TaskColumnLayout = {
  /** The pane is wide enough for the column. */
  fits: boolean;
  /** The column is where the extras are: it fits and has something in it. */
  extras: boolean;
  /** The column can be reached: it holds the extras and no reply has taken its room. */
  open: boolean;
  /** How far the pane's layout is to the side: the inline copies of the extras fold with it. */
  inline: MotionValue<number>;
  /** How far the column is shut: the inline subtask slot unfolds with it. */
  closed: MotionValue<number>;
  /** Space the card leaves beside itself for the column. */
  space: MotionValue<number>;
  /** That space as it would be with no reply beside the thread, which the workspace's cap reads. */
  restSpace: MotionValue<number>;
  opacity: MotionValue<number>;
  visibility: MotionValue<'hidden' | 'visible'>;
  /** Mounted while it can open, or is still shutting, so its last extra can close it. */
  columnMounted: boolean;
  /** Mounted while the inline copies are showing, or are about to. */
  inlineMounted: boolean;
};

/**
 * Chooses both endpoint layouts before anything moves, as Catch's split view does: crossing
 * the width springs the layout to the side or back, and the first extra or the last one
 * removed springs the column open or shut. The card makes room on those springs while the
 * inline copies fold and the column fades in, so nothing stretches and then snaps.
 *
 * `sources` are the kinds of extras, each with whether it is still loading, in a fixed order.
 * Only a change a loaded source made springs (`columnChangeLoaded`), so opening a task does not
 * replay the column's entry while a source still loading cannot hold a picked tag's spring.
 */
export function useTaskColumn({
  paneWidth,
  sources,
  reply,
}: {
  paneWidth: number | null;
  sources: readonly ColumnSource[];
  /** A comment written beside the thread, for which the column steps aside. */
  reply?: SideReply;
}): TaskColumnLayout {
  const fits = columnFits(paneWidth);
  const hasExtras = sources.some((source) => source.has);
  const committed = useRef(sources);
  const loaded = columnChangeLoaded(committed.current, sources);
  useEffect(() => {
    committed.current = sources;
  });
  const reduced = useReducedMotion() ?? false;
  // A task sliding away as another replaces it keeps its layout: adding a subtask lists it
  // on the parent just before the new subtask's page pushes the parent off.
  const leaving = !useIsPresent();
  const layout = useMotionValue(fits ? 1 : 0);
  const shown = useMotionValue(hasExtras ? 1 : 0);
  useSteadyTarget(layout, fits ? 1 : 0, !reduced, leaving);
  useSteadyTarget(shown, hasExtras ? 1 : 0, !reduced && loaded, leaving);
  const progress = useTransform(() => columnProgress(layout.get(), shown.get()));
  // A reply beside the thread shuts the column without moving its extras back into the card:
  // they wait in the column for it to open again.
  const none = useMotionValue(0);
  const aside = reply?.progress ?? none;
  const drawn = useTransform(() => progress.get() * (1 - aside.get()));
  const space = useTransform(() => columnSpace(drawn.get()));
  const restSpace = useTransform(() => columnSpace(progress.get()));
  const opacity = useTransform(() => columnOpacity(drawn.get()));
  const visibility = useTransform(() => (drawn.get() === 0 ? 'hidden' : 'visible'));
  // A new extra follows only the layout, so with the column there it goes straight to it
  // rather than showing inline first.
  const inline = useTransform(() => 1 - layout.get());
  const closed = useTransform(() => 1 - progress.get());
  const columnMounted = useMotionCheck(layout, (value) => value > 0) || fits;
  const inlineMounted = useMotionCheck(layout, (value) => value < 1) || !fits;
  return {
    fits,
    extras: fits && hasExtras,
    open: fits && hasExtras && !reply?.on,
    inline,
    closed,
    space,
    restSpace,
    opacity,
    visibility,
    columnMounted,
    inlineMounted,
  };
}

export type TaskWorkspaceLayout = {
  /** The pane is wide enough to be a workspace, with an activity pane beside the card. */
  fits: boolean;
  /** How far the comments and history are still in the card: their inline copy folds with it. */
  inline: MotionValue<number>;
  /** The activity pane's own width, and the space the card leaves for it as it opens. */
  width: number;
  space: MotionValue<number>;
  opacity: MotionValue<number>;
  visibility: MotionValue<'hidden' | 'visible'>;
  /** The widest the task's content (toolbars, card, column, pane and dock) gets. */
  maxWidth: MotionValue<number | 'none'>;
  /** Mounted while the activity pane can open, or is still shutting. */
  paneMounted: boolean;
  /** Mounted while the inline copy shows, or is about to. */
  inlineMounted: boolean;
  /** The activity pane's content, wider while a reply is written beside the thread. */
  contentWidth: MotionValue<number>;
  /** The pane a comment is written in beside the thread, beyond it (THR-254). */
  reply: {
    on: boolean;
    width: number;
    opacity: MotionValue<number>;
    visibility: MotionValue<'hidden' | 'visible'>;
    /** Mounted while it is open, or is still shutting. */
    mounted: boolean;
  };
};

/**
 * The workspace a very wide pane becomes, an expanded one above all, laid out as the column
 * is: both endpoint layouts are chosen before anything moves, and crossing the width springs
 * the comments and history out of the card into a pane of their own, or back. The pane always
 * has them, so only the width decides.
 */
export function useTaskWorkspace({
  paneWidth,
  column,
  reply,
}: {
  paneWidth: number | null;
  column: TaskColumnLayout;
  /** A comment written beside the thread: the pane widens beyond the thread for it. */
  reply?: SideReply;
}): TaskWorkspaceLayout {
  const fits = workspaceFits(paneWidth);
  const reduced = useReducedMotion() ?? false;
  const leaving = !useIsPresent();
  const layout = useMotionValue(fits ? 1 : 0);
  useSteadyTarget(layout, fits ? 1 : 0, !reduced, leaving);
  // The width it was laid out at, kept as it shuts, so the pane folds away from its own size.
  const [laidOut, setLaidOut] = useState(paneWidth ?? 0);
  if (fits && paneWidth !== null && paneWidth !== laidOut) setLaidOut(paneWidth);
  const width = activityWidth(laidOut);
  const restSpace = useTransform(() => activitySpace(layout.get(), width));
  // A reply beside the thread takes the column's room and some of the card's, while the task's
  // whole width stays as it rests without one.
  // The column's having extras is read as it rests, so it does not change under a reply.
  const { width: replyWidth, grow } = sideReplyLayout({
    paneWidth: laidOut,
    activity: width,
    column: column.extras,
  });
  const none = useMotionValue(0);
  const aside = reply?.progress ?? none;
  const space = useTransform(() => restSpace.get() + activitySpace(aside.get(), replyWidth));
  const contentWidth = useTransform(() => width + activitySpace(aside.get(), replyWidth));
  const opacity = useTransform(() => columnOpacity(layout.get()));
  const visibility = useTransform(() => (layout.get() === 0 ? 'hidden' : 'visible'));
  const inline = useTransform(() => 1 - layout.get());
  const maxWidth = useTransform(() => {
    const rest = workspaceMaxWidth({
      progress: layout.get(),
      paneWidth: laidOut,
      beside: restSpace.get() + column.restSpace.get(),
    });
    // A reply beside the thread widens the task into the margin it stands centred in.
    return rest === 'none' ? rest : rest + grow * aside.get();
  });
  const replyOpacity = useTransform(() => columnOpacity(aside.get()));
  const replyVisibility = useTransform(() => (aside.get() === 0 ? 'hidden' : 'visible'));
  const replyMounted = useMotionCheck(aside, (value) => value > 0) || (reply?.on ?? false);
  const paneMounted = useMotionCheck(layout, (value) => value > 0) || fits;
  const inlineMounted = useMotionCheck(layout, (value) => value < 1) || !fits;
  return {
    fits,
    inline,
    width,
    space,
    opacity,
    visibility,
    maxWidth,
    paneMounted,
    inlineMounted,
    contentWidth,
    reply: {
      on: reply?.on ?? false,
      width: replyWidth,
      opacity: replyOpacity,
      visibility: replyVisibility,
      mounted: replyMounted,
    },
  };
}

/**
 * An inline copy that folds away by `amount` (1 shown, 0 gone) while its column copy takes
 * over. It is measured whenever its content changes, so it folds from its real height in
 * either direction. Hidden, it is inert and out of the accessibility tree, so only one copy of
 * each control can be reached.
 */
export function Fold({
  amount,
  hidden,
  children,
  ...props
}: {
  amount: MotionValue<number>;
  hidden: boolean;
  children?: ReactNode;
  'data-fold'?: string;
}) {
  const measured = useMotionValue(0);
  const measure = useCallback(
    (element: HTMLDivElement | null) => {
      if (!element) return;
      const update = () => measured.set(element.getBoundingClientRect().height);
      update();
      const observer = new ResizeObserver(update);
      observer.observe(element);
      return () => observer.disconnect();
    },
    [measured],
  );
  const height = useTransform(() => foldHeight(amount.get(), measured.get()));
  // Clipped only while folding, so focus rings show at rest.
  const overflow = useTransform(() => (amount.get() >= 1 ? 'visible' : 'hidden'));
  const visibility = useTransform(() => (amount.get() <= 0 ? 'hidden' : 'visible'));
  return (
    <motion.div
      {...props}
      inert={hidden}
      aria-hidden={hidden || undefined}
      style={{ height, overflow, visibility, opacity: amount }}
    >
      {/* A flow root, so its children's margins are measured with it. */}
      <div ref={measure} className="flow-root">
        {children}
      </div>
    </motion.div>
  );
}

/**
 * The card with the column beside it, and in a workspace the activity pane beyond that. All
 * stop above the dock, and only the space the card leaves changes, never its height or its
 * scroller.
 */
export function TaskColumnFrame({
  layout,
  workspace,
  activity,
  card,
  children,
}: {
  layout: TaskColumnLayout;
  workspace?: TaskWorkspaceLayout;
  /** The comments and history, in the workspace's pane. */
  activity?: ReactNode;
  card: ReactNode;
  /** The extras, in order: tags, then subtasks, then whatever joins them. */
  children: ReactNode;
}) {
  const zero = useMotionValue(0);
  const activitySpace = workspace?.space ?? zero;
  const reserved = useTransform(() => layout.space.get() + activitySpace.get());
  return (
    <motion.div className="relative flex min-h-0 flex-1" style={{ paddingRight: reserved }}>
      {card}
      {layout.columnMounted && (
        // Kept mounted while empty, so removing the last extra can spring it shut.
        <motion.aside
          aria-label="Task sidebar"
          data-task-column=""
          inert={!layout.open}
          aria-hidden={!layout.open || undefined}
          className="absolute inset-y-0 right-0 min-h-0 overflow-hidden"
          style={{
            width: layout.space,
            right: activitySpace,
            opacity: layout.opacity,
            visibility: layout.visibility,
          }}
        >
          {/* At its full width throughout, so its content never reflows as it opens. */}
          <div className="absolute inset-y-0 right-0 w-64">
            <ScrollArea edges className="h-full [--scrollbar-inset:0.5rem]">
              <ScrollAreaViewport>
                <div data-scrollbar-gutter="" className="flex flex-col gap-6 p-1 pb-6">
                  {children}
                </div>
              </ScrollAreaViewport>
              <ScrollBar />
            </ScrollArea>
          </div>
        </motion.aside>
      )}
      {workspace?.paneMounted && (
        <motion.aside
          aria-label="Task activity"
          data-task-activity=""
          inert={!workspace.fits}
          aria-hidden={!workspace.fits || undefined}
          // Clipped, not hidden: a hidden box can be scrolled, and focusing the reply's editor
          // as it slides in would scroll it.
          className="absolute inset-y-0 right-0 min-h-0 overflow-clip"
          style={{
            width: workspace.space,
            opacity: workspace.opacity,
            visibility: workspace.visibility,
          }}
        >
          {/* At its full width throughout, as the column is, so it never reflows opening. A
              reply beside the thread widens it beyond the thread, which keeps its width. */}
          <motion.div
            className="absolute inset-y-0 right-0 overflow-clip"
            style={{ width: workspace.contentWidth }}
          >
            {activity}
          </motion.div>
        </motion.aside>
      )}
    </motion.div>
  );
}

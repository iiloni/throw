import type { ActivityEntry, Task } from '@throw/shared';
import { History, Link2, MessageCircle } from 'lucide-react';
import {
  animate,
  cancelFrame,
  frame,
  type MotionValue,
  motion,
  useReducedMotion,
} from 'motion/react';
import {
  type ReactNode,
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { z } from 'zod';
import { Collapse } from '@/components/Collapse/Collapse';
import {
  ScrollToBottom,
  scrollToward,
  useScrollToBottom,
} from '@/components/ScrollToBottom/ScrollToBottom';
import { SegmentedTabs } from '@/components/SegmentedTabs/SegmentedTabs';
import { useTabSwipe } from '@/components/SegmentedTabs/useTabSwipe';
import { Button } from '@/components/ui/button';
import { ScrollArea, ScrollAreaViewport, ScrollBar } from '@/components/ui/scroll-area';
import { addFiles } from '@/lib/attachFiles';
import type { TaskAttachment } from '@/lib/attachments';
import { signedInUserId, useTaskCommentReactions, useTaskTimeline } from '@/lib/collections';
import { storeCommentReply, useCommentReply, useHasCommentDraft } from '@/lib/commentDrafts';
import { FOCUS_COMMENT_EVENT, hasPendingComment, takePendingComment } from '@/lib/commentFocus';
import { useMarkCommentsRead } from '@/lib/commentReads';
import { addComment, deleteComment } from '@/lib/comments';
import { useCommentReactionsSupport, useCommentRepliesSupport } from '@/lib/compatibility';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { getServerUrl } from '@/lib/serverUrl';
import { useShortcut } from '@/lib/shortcuts';
import { stageFiles, useStagedFiles } from '@/lib/stagedFiles';
import { usePersistentState } from '@/lib/storage';
import { cn } from '@/lib/utils';
import { CommentComposer } from './CommentComposer';
import { lightComment } from './CommentReply';
import { CommentList, CommentPrompt } from './Comments';
import { type HistoryContext, hasCommentText } from './history';
import { TaskHistory } from './TaskHistory';
import { activitySurface } from './timelineParts';

const FOCUS_EVENT = 'throw:focus-history';
const FOCUS_LINKS_EVENT = 'throw:focus-links';
const basePanels = ['comments', 'history'] as const;
const allPanels = ['comments', 'history', 'links'] as const;
// `none` hides all panels; any other stored value falls back to Comments.
const tabSchema = z.enum([...allPanels, 'none']);

/**
 * Shows a history entry: the timeline turns to its History tab, opening it if all were
 * hidden, then focuses the entry.
 */
export function focusHistory(id: string) {
  window.dispatchEvent(new CustomEvent(FOCUS_EVENT, { detail: id }));
}

/**
 * Turns to the Links tab when links live in the tabs (narrow panes and phones), so a task
 * just linked from the dock shows up right away.
 */
export function focusLinks() {
  window.dispatchEvent(new CustomEvent(FOCUS_LINKS_EVENT));
}

/** Room left above the tabs on a desktop pane, which has no toolbar floating over it. */
const REVEAL_MARGIN = 16;
/** Longest a reveal waits for the panel to show, and to finish opening (ms). */
const REVEAL_WITHIN = 1500;
const REVEAL_FOR = 3000;
const noop = () => {};

/**
 * Scrolls the task's scroller down to show a panel being turned to, in step with the panel
 * opening: to the end when the whole panel fits below the tabs, or else until the tabs reach
 * the top of the view, below the toolbars floating over it on a phone. It only moves down,
 * and leaves a panel that will fit in view alone. A scroll of the user's own cancels it.
 *
 * Called before the panel changes, so it knows the height the panel opens from. Each frame,
 * after motion has drawn the panel's height, the scroll covers as much of its way as the
 * height has of its own, so the two arrive together and the scroll is never cut short by an
 * end that has not opened yet. Following that end does not bounce off it (`scrollBounce`).
 */
function revealPanel(section: HTMLElement, panelId: string, instant: boolean) {
  const scroller = section.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  const box = section.querySelector<HTMLElement>('[data-collapse]');
  const content = box?.firstElementChild;
  if (!scroller || !box || !(content instanceof HTMLElement)) return noop;
  const tabs = section.querySelector<HTMLElement>('[role="tablist"]') ?? section;
  const style = getComputedStyle(scroller);
  // A phone's scroll padding keeps focus clear of its floating toolbars and dock.
  const above = Math.max(Number.parseFloat(style.scrollPaddingTop) || 0, REVEAL_MARGIN);
  const below = Number.parseFloat(style.scrollPaddingBottom) || 0;
  const from = scroller.scrollTop;
  const fromHeight = box.hidden ? 0 : box.getBoundingClientRect().height;
  const started = performance.now();
  let checked = false;
  const stop = () => {
    cancelFrame(step);
    scroller.removeEventListener('wheel', stop);
    scroller.removeEventListener('touchstart', stop);
  };
  function step() {
    const panel = document.getElementById(panelId);
    const elapsed = performance.now() - started;
    if (!scroller || !box || !(content instanceof HTMLElement)) return;
    if (!panel || panel.hidden) {
      if (elapsed > REVEAL_WITHIN) stop();
      return;
    }
    const settled = box.getAttribute('data-collapse') === 'open';
    const view = scroller.getBoundingClientRect();
    const boxRect = box.getBoundingClientRect();
    const height = boxRect.height;
    // The panel's own height, laid out in full while the box around it opens.
    const full = content.offsetHeight;
    const scrollTop = scroller.scrollTop;
    const end = scroller.scrollHeight - height + full - scroller.clientHeight;
    const tabsAt = tabs.getBoundingClientRect().top - view.top + scrollTop;
    const goal = Math.min(tabsAt - above, end);
    if (!checked) {
      checked = true;
      const panelEnd = boxRect.top - view.top + scrollTop + full;
      if (panelEnd <= from + scroller.clientHeight - below || goal <= from + 1) {
        stop();
        return;
      }
      // Nothing to keep step with: the new panel is as tall as the one it replaces.
      if (!settled && Math.abs(full - fromHeight) < 1) {
        stop();
        scroller.scrollTo({ top: goal, behavior: instant ? 'instant' : 'smooth' });
        return;
      }
    }
    if (settled || elapsed > REVEAL_FOR) {
      stop();
      scroller.scrollTop = goal;
      return;
    }
    const progress = Math.min(Math.max((height - fromHeight) / (full - fromHeight), 0), 1);
    scroller.scrollTop = Math.max(from + (goal - from) * progress, scrollTop);
  }
  frame.postRender(step, true);
  scroller.addEventListener('wheel', stop, { passive: true });
  scroller.addEventListener('touchstart', stop, { passive: true });
  return stop;
}

/**
 * Puts the caret in the comment composer once it is on screen: its editor loads on demand, and
 * a panel turned to from another shows a frame later, too late for the editor's own autofocus
 * in some browsers. Gives up after a moment, or if focus has been taken somewhere else.
 */
function focusComposer(section: HTMLElement) {
  const from = document.activeElement;
  const started = performance.now();
  function step() {
    const editor = section.querySelector<HTMLElement>('.comment-composer [contenteditable="true"]');
    if (editor && document.activeElement === editor) return;
    if (document.activeElement !== from && !section.contains(document.activeElement)) return;
    if (editor && !editor.closest('[hidden]')) {
      editor.focus({ preventScroll: true });
      editor.scrollIntoView({ block: 'nearest' });
      if (document.activeElement === editor) return;
    }
    if (performance.now() - started < REVEAL_WITHIN) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

/**
 * Puts the caret at the end of the comment being written in `container` once its editor is
 * there and can be reached: written beside the thread or below it, the comment's other place
 * mounts a fresh editor from its draft (THR-254). Gives up after a moment, or once focus has
 * gone somewhere other than the page itself.
 */
function moveCaretTo(container: () => HTMLElement | null) {
  const from = document.activeElement;
  const started = performance.now();
  function step() {
    const active = document.activeElement;
    if (
      active &&
      active !== from &&
      active !== document.body &&
      !active.closest('.comment-composer')
    )
      return;
    const editor = [
      ...(container()?.querySelectorAll<HTMLElement>(
        '.comment-composer [contenteditable="true"]',
      ) ?? []),
    ].find((element) => !element.closest('[inert], [hidden]'));
    if (editor && document.activeElement === editor) return;
    if (editor) {
      editor.focus({ preventScroll: true });
      if (document.activeElement === editor) {
        const selection = window.getSelection();
        selection?.selectAllChildren(editor);
        selection?.collapseToEnd();
        return;
      }
    }
    if (performance.now() - started < REVEAL_WITHIN) requestAnimationFrame(step);
  }
  requestAnimationFrame(step);
}

/**
 * Scrolls the thread's own scroller to the comment `id`, its head just below the scroller's
 * top so a long one reads from its start, and lights it. Only the thread scrolls.
 */
function showInThread(section: HTMLElement, id: string, reducedMotion: boolean, light: boolean) {
  const item = section.querySelector<HTMLElement>(`[id="history-${id}"]`);
  const scroller = item?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
  if (!item || !scroller) return;
  const view = scroller.getBoundingClientRect();
  const box = item.getBoundingClientRect();
  // Already in full view: nothing to move.
  if (!light && box.top >= view.top && box.bottom <= view.bottom) return;
  const top = scroller.scrollTop + box.top - view.top - REVEAL_MARGIN;
  threadScrolls.get(scroller)?.stop();
  if (reducedMotion) scroller.scrollTop = top;
  else {
    // Frame by frame rather than the browser's smooth scroll, which Firefox drops when the
    // thread's foot shrinks under it (the composer folding to its note) and clamps the scroll.
    const stop = () => {
      controls.stop();
      settle();
    };
    const settle = () => {
      threadScrolls.delete(scroller);
      scroller.removeEventListener('wheel', stop);
      scroller.removeEventListener('touchstart', stop);
    };
    const controls = animate(scroller.scrollTop, top, {
      ...springs.pane,
      onUpdate: (value) => {
        scroller.scrollTop = value;
      },
      onComplete: settle,
    });
    threadScrolls.set(scroller, { stop });
    // The reader's own scroll ends it.
    scroller.addEventListener('wheel', stop, { passive: true });
    scroller.addEventListener('touchstart', stop, { passive: true });
  }
  if (light) lightComment(item);
}

const threadScrolls = new WeakMap<HTMLElement, { stop: () => void }>();

/** The height a box springing its height (a comment arriving, the prompt) comes to rest at. */
function restingHeight(box: HTMLElement, content: Element | null | undefined) {
  return content instanceof HTMLElement ? content.offsetHeight : box.offsetHeight;
}

/**
 * Brings the comment `id`, just posted, into full view in `scroller` (the pane's thread, the
 * desktop card, the phone's task), and the prompt below it as well when both fit (THR-300). It
 * moves no further than it must from where the reader was, and a comment taller than the view
 * is shown from its head.
 *
 * Called as the comment is posted, before the thread changes. The composer's surface keeps its
 * height until its swap to the prompt takes it over: the arriving card measures itself in that
 * same commit, and a thread laid out then with the composer already gone is shorter, so the
 * browser would take the scroll back and drop the comments above. The scroller's anchoring is
 * off until it ends, or Firefox moves the thread by itself as the composer gives way. The card
 * opens its room as the composer folds back into the prompt, the two on springs that keep
 * different time, so the goal is where they come to rest, not where they are: the scroll then
 * travels once, never back. It is read again on every frame until it holds still
 * (`scrollToward`), for what still changes: the card taking its editor, the dock and keyboard
 * going. A scroll of the reader's own ends it. Returns a function that stops it.
 */
function revealPosted(
  scroller: HTMLElement,
  section: HTMLElement,
  id: string,
  { instant, onSettle }: { instant: boolean; onSettle: () => void },
) {
  const started = performance.now();
  const from = scroller.scrollTop;
  const anchoring = scroller.style.overflowAnchor;
  scroller.style.overflowAnchor = 'none';
  let stopScroll: (() => void) | null = null;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    scroller.style.overflowAnchor = anchoring;
    onSettle();
  };
  const prompt = section.querySelector<HTMLElement>(
    '[role="tabpanel"][id$="-comments"] > [data-swap]',
  );
  if (prompt) {
    // `Swap` takes the height over from here, or lets it go when nothing springs.
    prompt.style.height = `${prompt.offsetHeight}px`;
    prompt.style.overflow = 'clip';
  }
  threadScrolls.get(scroller)?.stop();
  let waiting = requestAnimationFrame(function find(now) {
    const item = section.querySelector<HTMLElement>(`[id="history-${id}"]`);
    if (!item || !scroller.contains(item)) {
      if (now - started < REVEAL_WITHIN) waiting = requestAnimationFrame(find);
      else end();
      return;
    }
    stopScroll = scrollToward(
      scroller,
      () => {
        const style = getComputedStyle(scroller);
        const view = scroller.getBoundingClientRect();
        // A phone's scroll padding keeps clear of its floating toolbars and dock.
        const above = Math.max(Number.parseFloat(style.scrollPaddingTop) || 0, REVEAL_MARGIN);
        const below = Math.max(Number.parseFloat(style.scrollPaddingBottom) || 0, REVEAL_MARGIN);
        const at = (y: number) => y - view.top + scroller.scrollTop;
        const box = item.getBoundingClientRect();
        const height = restingHeight(item, item.firstElementChild);
        const grows = height - box.height;
        const top = at(box.top);
        const foot = top + height;
        // The prompt, below the comment, moves down as the comment opens.
        const promptHeight = prompt
          ? restingHeight(prompt, prompt.querySelector(':scope > [data-swap-content]'))
          : 0;
        const shrinks = prompt ? prompt.offsetHeight - promptHeight : 0;
        const promptFoot = prompt
          ? at(prompt.getBoundingClientRect().top) + grows + promptHeight
          : foot;
        const furthest = scroller.scrollHeight - scroller.clientHeight + grows - shrinks;
        // The furthest the view can be scrolled with the comment's head still in it.
        const head = top - above;
        const showing = (y: number) => y - (scroller.clientHeight - below);
        const least = showing(promptFoot) <= head ? showing(promptFoot) : showing(foot);
        const goal = least <= head ? Math.min(Math.max(from, least), head) : head;
        // Never back past where the reader was: the card may not have laid out its text yet.
        return Math.min(Math.max(goal, 0), Math.max(furthest, from));
      },
      {
        follow: true,
        instant,
        // Its text takes its editor in its turn (THR-284), which can change its height after
        // the scroll has otherwise come to rest.
        until: () =>
          item.querySelector('.bn-editor') !== null ||
          (item.querySelector('.comment-body') === null &&
            item.querySelector('[data-files]') !== null),
        onSettle: end,
      },
    );
  });
  return () => {
    cancelAnimationFrame(waiting);
    stopScroll?.();
    end();
  };
}

/** A flag raised until the next frame is drawn. */
function untilNextFrame() {
  let raised = false;
  return {
    raise: () => {
      if (raised) return;
      raised = true;
      requestAnimationFrame(() => {
        raised = false;
      });
    },
    get: () => raised,
  };
}

/**
 * Keeps the activity pane's thread at its end, where the latest comments and the prompt are,
 * while it rests there: comments syncing, their text rendering, the composer opening and the
 * pane springing to its width all change its height. Growing moves no scroll of its own, so it
 * lets go when something scrolls the thread away from the end, and holds again when the reader
 * brings it back there. A jump to a comment lets go with `leave`; only the reader's own scroll
 * holds it again, not the thread settling at its end under the jump.
 *
 * A scroll is told on the next frame, and the thread can grow before that: Motion also draws after
 * a React commit, between frames, so an arriving comment's room opens further by then (THR-401).
 * Being short of the end is therefore no sign of a scroll away from it; standing higher than the
 * hold left the thread is.
 *
 * Content taken out and put back within one task (comment bodies taking their editors as the
 * pane finishes opening) clamps the scroll to the shorter thread, which is as tall again by the
 * time the scroll is told and no observer sees resized. The end is taken back as the change
 * lands, before a frame can paint the thread at its top; the scroll it raises is no reader's
 * either, in case the clamp comes later.
 */
function holdAtEnd(scroller: HTMLElement, from: 'end' | 'here') {
  let held = from === 'end';
  let left = false;
  // Where the thread stood when it was last seen at its end.
  let rest = 0;
  const reshaped = untilNextFrame();
  const touched = untilNextFrame();
  const atEnd = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
  const toEnd = () => {
    if (!held) return;
    scroller.scrollTop = scroller.scrollHeight;
    rest = scroller.scrollTop;
  };
  const onScroll = () => {
    if (held && !atEnd()) {
      const grew = scroller.scrollTop >= rest;
      if (grew || (reshaped.get() && !touched.get())) return toEnd();
    }
    held = !left && atEnd();
    if (held) rest = scroller.scrollTop;
  };
  const byReader = () => {
    left = false;
    touched.raise();
  };
  const reader = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
  const content = scroller.firstElementChild;
  const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(toEnd);
  const changes =
    typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver(() => {
          reshaped.raise();
          if (!touched.get()) toEnd();
        });
  toEnd();
  observer?.observe(scroller);
  if (content) {
    observer?.observe(content);
    changes?.observe(content, { childList: true, subtree: true });
  }
  scroller.addEventListener('scroll', onScroll, { passive: true });
  for (const type of reader) scroller.addEventListener(type, byReader, { passive: true });
  return {
    leave: () => {
      held = false;
      left = true;
    },
    /**
     * Holds the end again once a scroll that was not the reader's own reaches it, or at once if
     * the thread is already there.
     */
    resume: () => {
      left = false;
      held = atEnd();
      if (held) rest = scroller.scrollTop;
    },
    stop: () => {
      observer?.disconnect();
      changes?.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      for (const type of reader) scroller.removeEventListener(type, byReader);
    },
  };
}

/**
 * A comment written beside the thread in a workspace (THR-254): whether it is, the toggle, and
 * the geometry of the pane it is written in (`TaskWorkspaceLayout`).
 */
export type BesideComposer = {
  on: boolean;
  /** This device writes comments beside the thread when there is room (`on` while writing). */
  preferred: boolean;
  /** Turns writing beside the thread on or off; `true` turns it on whatever it was. */
  toggle: (on?: boolean) => void;
  threadWidth: number;
  width: number;
  opacity: MotionValue<number>;
  visibility: MotionValue<'hidden' | 'visible'>;
  mounted: boolean;
};

export function TaskRefusalNotice({ taskId }: { taskId: string }) {
  const { timeline } = useTaskTimeline(taskId);
  const storageKey = `throw-refusals:${getServerUrl()}:${signedInUserId}:${taskId}`;
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]');
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === 'string')
        : [];
    } catch {
      return [];
    }
  });
  const refused = timeline.filter(
    (item) =>
      item.type === 'entry' &&
      item.entry.userId === signedInUserId &&
      item.entry.changes.some((change) => !change.applied) &&
      !dismissed.includes(item.id),
  );
  if (!refused.length) return null;
  return (
    <aside
      aria-label="Unapplied changes"
      className="mt-5 rounded-2xl bg-foreground/[0.06] p-4 text-sm"
    >
      <p>
        {refused.length === 1
          ? 'A change was not applied when it synced.'
          : `${refused.length} updates had changes that were not applied when they synced.`}
      </p>
      <div className="mt-1 flex flex-wrap gap-2">
        <Button variant="link" className="px-0" onClick={() => focusHistory(refused[0]!.id)}>
          Review in history
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            const next = [...dismissed, ...refused.map((item) => item.id)];
            setDismissed(next);
            try {
              localStorage.setItem(storageKey, JSON.stringify(next));
            } catch {
              /* Dismiss for this visit if storage is unavailable. */
            }
          }}
        >
          Dismiss notice
        </Button>
      </div>
    </aside>
  );
}

export function TaskTimeline({
  task,
  context,
  onRecoverDescription,
  links,
  files,
  canAttach = false,
  variant = 'inline',
  active = true,
  composer,
  beside: besideLayout,
}: {
  task: Task;
  context: HistoryContext;
  onRecoverDescription: (entry: ActivityEntry) => void;
  /** The files of the task's comments. */
  files?: readonly TaskAttachment[];
  /** Whether a comment can take files. */
  canAttach?: boolean;
  /**
   * Below the description in the card, or as the workspace's activity pane (ADR 0012): there
   * its tabs stand above its own scroller, and one of its panels is always open.
   */
  variant?: 'inline' | 'pane';
  /**
   * The copy that can be reached while both are drawn: only it takes the task's keys and
   * turns to a panel asked for.
   */
  active?: boolean;
  /**
   * Which task a comment is being written for, kept by the caller so both copies share it. The
   * caller also lets an empty reply go: a copy that goes away does not mean the composer closed.
   */
  composer: { taskId: string | null; set: (taskId: string | null) => void };
  /** In a workspace's pane, writing a comment beside the thread rather than below it. */
  beside?: BesideComposer;
  /**
   * Relations as a 3rd tab on narrow panes and phones; wide desktop panes move them to the
   * side column (ADR 0012) and animate the 3rd tab out.
   */
  links?: {
    inTabs: boolean;
    mounted: boolean;
    count: number;
    blocked: boolean;
    content: ReactNode;
    add?: ReactNode;
  };
}) {
  const { timeline, isLoading } = useTaskTimeline(task.id);
  const reactions = useTaskCommentReactions(task.id);
  const reactionsSupported = useCommentReactionsSupport();
  const repliesSupported = useCommentRepliesSupport();
  const replyToId = useCommentReply(task.id);
  const pane = variant === 'pane';
  const beside = pane ? besideLayout : undefined;
  const besideOn = beside?.on ?? false;
  const besidePane = useRef<HTMLDivElement | null>(null);
  // Each time a comment moves beside the thread its editor starts afresh from the draft, even
  // when the last one is still fading out (a comment just sent).
  const [besideSession, setBesideSession] = useState(0);
  const [wasBeside, setWasBeside] = useState(besideOn);
  if (wasBeside !== besideOn) {
    setWasBeside(besideOn);
    if (besideOn) setBesideSession(besideSession + 1);
  }
  // So does one in a copy that takes over again before it has gone: the comment was written in
  // the other copy meanwhile, and an editor left from before would store its older text.
  const [activeSession, setActiveSession] = useState(0);
  const [wasActive, setWasActive] = useState(active);
  if (wasActive !== active) {
    setWasActive(active);
    if (active) setActiveSession(activeSession + 1);
  }
  // Which task the composer is open for: the timeline stays mounted as the pane switches tasks.
  const setComposingFor = composer.set;
  const composing = composer.taskId === task.id;
  const hasStagedFiles = useStagedFiles(task.id).length > 0;
  const hasDraft = useHasCommentDraft(task.id) || hasStagedFiles;
  const [stored, setTab] = usePersistentState('throw-task-timeline-tab', tabSchema, 'comments');
  const [lastBase, setLastBase] = useState<'comments' | 'history'>(
    stored === 'history' ? 'history' : 'comments',
  );
  if ((stored === 'comments' || stored === 'history') && stored !== lastBase) setLastBase(stored);
  const showLinks = links?.inTabs ?? false;
  const reducedMotion = useReducedMotion();
  const ids = useId();
  const section = useRef<HTMLElement | null>(null);
  const stopReveal = useRef<(() => void) | null>(null);
  useEffect(() => () => stopReveal.current?.(), []);
  // A tab turned to by hand (or a link just made) brings its panel into view.
  const turnTo = useCallback(
    (next: (typeof allPanels)[number] | null) => {
      stopReveal.current?.();
      stopReveal.current = null;
      // Measured before the change, from the panel as it stands. The pane has its own
      // scroller, with its tabs above it, so there is nothing to bring into view.
      if (next !== null && section.current && !pane)
        stopReveal.current = revealPanel(section.current, `${ids}-${next}`, reducedMotion === true);
      setTab(next ?? 'none');
    },
    [setTab, ids, reducedMotion, pane],
  );
  const tab =
    stored === 'none'
      ? pane
        ? lastBase
        : null
      : !showLinks && stored === 'links'
        ? lastBase
        : stored;
  // The panel showing, or the one on its way out (and back in) while all are hidden.
  const [panel, setPanel] = useState(tab ?? 'comments');
  if (tab !== null && tab !== panel) setPanel(tab);
  // Whether the open panel has finished opening, so an entry in it has its place.
  const [laidOut, setLaidOut] = useState(tab !== null);
  if (tab === null && laidOut) setLaidOut(false);
  // Switching panels in place follows the tabs at a lower priority, so the indicator starts
  // moving before the panels change. While opening, the panel measured must be the new one.
  const deferredPanel = useDeferredValue(panel);
  const shown = laidOut ? deferredPanel : panel;
  const swipe = useTabSwipe({
    value: tab,
    shown: tab === null ? null : shown,
    values: showLinks ? allPanels : basePanels,
    onValueChange: turnTo,
  });
  const swipeRef = swipe.ref;
  const sectionRef = useCallback(
    (element: HTMLElement | null) => {
      section.current = element;
      swipeRef(element);
    },
    [swipeRef],
  );
  // The open task's keys turn its tabs, and `C` starts a comment (or returns to the one begun).
  useShortcut('taskComments', () => turnTo('comments'), active);
  useShortcut('taskHistory', () => turnTo('history'), active);
  useShortcut('taskLinks', () => (showLinks ? turnTo('links') : false), active);
  useShortcut(
    'taskComment',
    () => {
      if (tab !== 'comments') turnTo('comments');
      if (!composing) setComposingFor(task.id);
      if (beside?.preferred) moveCaretTo(() => besidePane.current);
      else if (section.current) focusComposer(section.current);
    },
    active,
  );
  // The prompt opens the composer where its own editor takes the caret, or beside the thread,
  // whose editor mounts in a pane still fading in: the caret is put there (THR-282).
  const compose = () => {
    setComposingFor(task.id);
    if (beside?.preferred) moveCaretTo(() => besidePane.current);
  };
  const [focusing, setFocusing] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    const onFocus = (event: Event) => {
      if (!(event instanceof CustomEvent) || typeof event.detail !== 'string') return;
      setTab('history');
      setFocusing(event.detail);
    };
    window.addEventListener(FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_EVENT, onFocus);
  }, [setTab, active]);
  useEffect(() => {
    if (!showLinks || !active) return;
    const onFocusLinks = () => turnTo('links');
    window.addEventListener(FOCUS_LINKS_EVENT, onFocusLinks);
    return () => window.removeEventListener(FOCUS_LINKS_EVENT, onFocusLinks);
  }, [showLinks, turnTo, active]);
  useEffect(() => {
    if (!focusing || shown !== 'history' || !laidOut) return;
    const element = document.getElementById(`history-${focusing}`);
    element?.scrollIntoView({ block: 'center', behavior: 'instant' });
    element?.focus({ preventScroll: true });
    setFocusing(null);
  }, [focusing, shown, laidOut]);
  const comments = timeline.filter((item) => item.type === 'comment');
  // A comment a notification opened the task for: Comments turns to show it, and it is brought
  // into view once the panel is laid out and the comment has arrived.
  const [focusingComment, setFocusingComment] = useState<{ taskId: string; id: string } | null>(
    null,
  );
  useEffect(() => {
    if (!active) return;
    const take = () => {
      const id = takePendingComment(task.id);
      if (!id) return;
      setTab('comments');
      setFocusingComment({ taskId: task.id, id });
    };
    take();
    window.addEventListener(FOCUS_COMMENT_EVENT, take);
    return () => window.removeEventListener(FOCUS_COMMENT_EVENT, take);
  }, [active, task.id, setTab]);
  const commentCount = comments.length;
  // The pane's thread, kept at its end on Comments (THR-282).
  const thread = useRef<HTMLDivElement | null>(null);
  const [threadElement, setThreadElement] = useState<HTMLDivElement | null>(null);
  const threadRef = useCallback((element: HTMLDivElement | null) => {
    thread.current = element;
    setThreadElement(element);
  }, []);
  const hold = useRef<ReturnType<typeof holdAtEnd> | null>(null);
  // The jump to the thread's end (THR-283), offered once it is well out of view; landing there
  // holds the thread at its end again, as the reader's own scroll would.
  const jumpToEnd = useScrollToBottom(threadElement);
  const jumpThread = jumpToEnd
    ? () => {
        hold.current?.resume();
        jumpToEnd();
      }
    : null;
  // A jump to a comment takes the thread away from its end.
  const release = useCallback(() => hold.current?.leave(), []);
  // Comments open at their end, where the latest are; History, newest first, at its top. A
  // comment asked for (a notification) or a history entry is shown instead.
  useLayoutEffect(() => {
    const scroller = thread.current;
    if (!pane || !scroller) return;
    if (shown !== 'comments') scroller.scrollTop = 0;
    else hold.current = holdAtEnd(scroller, hasPendingComment(task.id) ? 'here' : 'end');
    return () => {
      hold.current?.stop();
      hold.current = null;
    };
  }, [pane, shown, task.id]);
  useEffect(() => {
    if (!focusingComment) return;
    release();
    if (shown !== 'comments' || !laidOut) return;
    if (focusingComment.taskId !== task.id) {
      setFocusingComment(null);
      return;
    }
    const item = section.current?.querySelector<HTMLElement>(
      `[id="history-${focusingComment.id}"]`,
    );
    // Not synced yet: tried again as comments arrive.
    if (!item || commentCount === 0) return;
    item.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'instant' : 'smooth' });
    item.focus({ preventScroll: true });
    lightComment(item);
    setFocusingComment(null);
  }, [focusingComment, shown, laidOut, task.id, commentCount, reducedMotion, release]);
  // A reply whose comment was deleted meanwhile is posted as a plain comment.
  const replyTarget = replyToId
    ? (comments.find((item) => item.id === replyToId)?.comment ?? null)
    : null;
  const reply = useCallback(
    (commentId: string) => {
      storeCommentReply(task.id, commentId);
      setComposingFor(task.id);
      if (beside?.preferred) moveCaretTo(() => besidePane.current);
      else if (section.current) focusComposer(section.current);
    },
    [task.id, setComposingFor, beside?.preferred],
  );
  const replyTargetId = replyTarget?.id ?? null;
  // A comment posted, from below the thread or beside it, is brought into view in the thread
  // (THR-300); in the pane, landing at the end holds the thread there again.
  const stopPosted = useRef<(() => void) | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another task's comment is not followed.
  useEffect(() => () => stopPosted.current?.(), [task.id]);
  const showPosted = (id: string) => {
    stopPosted.current?.();
    stopPosted.current = null;
    const scroller = pane
      ? thread.current
      : section.current?.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!section.current || !scroller) return;
    // The end is not held meanwhile: the card and the prompt spring at their own pace, and
    // following the end they make would move the thread back and forth.
    const held = hold.current;
    held?.leave();
    stopPosted.current = revealPosted(scroller, section.current, id, {
      instant: reducedMotion === true,
      onSettle: () => held?.resume(),
    });
  };
  // Moving beside the thread brings the comment being answered into view there, to read.
  useEffect(() => {
    if (!besideOn || !replyTargetId || !section.current) return;
    release();
    showInThread(section.current, replyTargetId, reducedMotion === true, false);
  }, [besideOn, replyTargetId, reducedMotion, release]);
  const toggleBeside = useCallback(
    (on?: boolean) => {
      if (!beside) return;
      const next = on ?? !beside.on;
      beside.toggle(next);
      moveCaretTo(() => (next ? besidePane.current : section.current));
    },
    [beside],
  );
  // Writes beside the thread, or below it again; from the task, starts a comment beside it.
  useShortcut(
    'commentBeside',
    () => {
      if (!beside) return false;
      if (composing) return toggleBeside();
      if (tab !== 'comments') turnTo('comments');
      setComposingFor(task.id);
      toggleBeside(true);
    },
    active && beside !== undefined,
  );
  // Comments on screen are read: the task's card stops marking them new.
  useMarkCommentsRead(
    signedInUserId,
    task.id,
    comments.map((item) => item.comment),
    active && tab === 'comments' && shown === 'comments',
  );
  const entries = timeline.flatMap((item) => (item.type === 'entry' ? [item.entry] : []));
  const empty = (text: string) => (
    <p className="px-1 py-4 text-muted-foreground text-sm">
      {isLoading ? 'History has not synced yet.' : text}
    </p>
  );
  const tabOptions = [
    {
      value: 'comments' as const,
      id: `${ids}-comments-tab`,
      controls: `${ids}-comments`,
      label: comments.length ? `Comments · ${comments.length}` : 'Comments',
      icon: <MessageCircle className="relative size-4 shrink-0" aria-hidden />,
    },
    {
      value: 'history' as const,
      id: `${ids}-history-tab`,
      controls: `${ids}-history`,
      label: 'History',
      icon: <History className="relative size-4 shrink-0" aria-hidden />,
    },
    ...(links
      ? [
          {
            value: 'links' as const,
            id: `${ids}-links-tab`,
            controls: `${ids}-links`,
            label: links.count ? `Links · ${links.count}` : 'Links',
            icon: <Link2 className="relative size-4 shrink-0" aria-hidden />,
            badge: links.blocked ? (
              <>
                <span
                  aria-hidden
                  className="relative ml-1.5 size-1.5 shrink-0 rounded-full bg-destructive"
                />
                <span className="sr-only">, blocked</span>
              </>
            ) : undefined,
            hidden: !showLinks,
          },
        ]
      : []),
  ];
  const tabs = (
    <SegmentedTabs
      label={showLinks ? 'Comments, history and links' : 'Comments and history'}
      value={tab}
      onValueChange={turnTo}
      collapsible={!pane}
      drag={swipe.drag}
      options={tabOptions}
    />
  );
  /**
   * The comment being written: below the thread in its prompt, or filling the pane beside it.
   * Both read the draft as they mount, so moving between them keeps the text.
   */
  const commentComposer = (filling: boolean, session: number) => (
    <CommentComposer
      key={`${filling ? 'beside' : 'below'}:${task.id}:${session}`}
      bare
      fill={filling}
      draftFor={task.id}
      mentionsIn={task.workspaceId}
      attachTo={canAttach ? { draft: task.id, workspaceId: task.workspaceId } : undefined}
      replyTo={repliesSupported ? replyTarget : null}
      onClearReply={() => storeCommentReply(task.id, null)}
      onShowReply={
        filling && replyTargetId
          ? () => {
              release();
              if (section.current)
                showInThread(section.current, replyTargetId, reducedMotion === true, true);
            }
          : undefined
      }
      beside={beside && { on: filling, toggle: () => toggleBeside(!filling) }}
      onSave={(body, files) => {
        const answers = repliesSupported ? replyTargetId : null;
        const id = addComment(task.id, body, answers);
        storeCommentReply(task.id, null);
        haptics.success();
        void addFiles(task.id, files, id).then(({ ids: kept, failed }) => {
          if (!failed.length) return;
          // They are picked still, for another try, and a comment that was only them goes again.
          stageFiles(task.id, failed);
          if (kept.length || hasCommentText(body)) return;
          deleteComment(id);
          if (answers) storeCommentReply(task.id, answers);
        });
        setComposingFor(null);
        // Before the thread changes: React commits it once this has returned.
        showPosted(id);
      }}
      onCancel={() => {
        storeCommentReply(task.id, null);
        setComposingFor(null);
      }}
    />
  );
  // Panels stay mounted, so a comment being written survives switching tabs or hiding them.
  const panels = (
    <motion.div style={{ x: swipe.x, opacity: swipe.opacity }}>
      <div
        role="tabpanel"
        id={`${ids}-comments`}
        aria-labelledby={`${ids}-comments-tab`}
        hidden={shown !== 'comments'}
        className="pt-2"
      >
        {!comments.length && !composing && empty('No comments yet.')}
        <CommentList
          comments={comments}
          files={files}
          canAttach={canAttach}
          loading={isLoading}
          reactions={reactionsSupported ? reactions : null}
          onReply={repliesSupported ? reply : undefined}
          replyingTo={besideOn && composing ? replyTargetId : null}
        />
        <CommentPrompt
          composing={composing}
          hasDraft={hasDraft}
          onCompose={compose}
          beside={besideOn}
          onWriteHere={() => toggleBeside(false)}
          composer={commentComposer(false, activeSession)}
        />
      </div>
      <div
        role="tabpanel"
        id={`${ids}-history`}
        aria-labelledby={`${ids}-history-tab`}
        hidden={shown !== 'history'}
        className="pt-2"
      >
        {!entries.length && empty('No history yet.')}
        <TaskHistory
          entries={entries}
          loading={isLoading}
          today={new Date().toDateString()}
          context={context}
          onRecoverDescription={onRecoverDescription}
        />
      </div>
      {links && (
        <div
          role="tabpanel"
          id={`${ids}-links`}
          aria-labelledby={`${ids}-links-tab`}
          hidden={shown !== 'links'}
          className="pt-2"
        >
          {links.mounted && (
            <div className="flex flex-col gap-3">
              {links.count > 0 ? (
                links.content
              ) : (
                <p className="px-1 pt-2 pb-1 text-muted-foreground text-sm">Nothing linked yet.</p>
              )}
              {links.add}
            </div>
          )}
        </div>
      )}
    </motion.div>
  );
  // Swiping sideways over the tabs or a panel turns between them; scrolling stays the pane's.
  if (pane)
    return (
      // The thread keeps its width; a comment written beside it stands beyond, where the
      // workspace widens the pane to show it (THR-254).
      <div className="absolute inset-y-0 left-0 flex gap-3">
        <section
          aria-label="Task history"
          data-task-timeline="pane"
          className={cn(activitySurface, 'touch-pan-y')}
          style={{ width: beside?.threadWidth }}
          ref={sectionRef}
          {...swipe.handlers}
        >
          <div className="shrink-0 px-4 pt-4 pb-1">{tabs}</div>
          <ScrollArea edges className="min-h-0 flex-1 [--scrollbar-inset:0.75rem]">
            <ScrollAreaViewport ref={threadRef} className={cn(jumpThread && 'scroll-pb-20')}>
              <div className="px-4 pb-6">{panels}</div>
            </ScrollAreaViewport>
            <ScrollBar />
            <ScrollToBottom
              onJump={jumpThread}
              hidden={!active}
              className="pointer-events-auto absolute right-5 bottom-4"
            />
          </ScrollArea>
        </section>
        {beside?.mounted && (
          <motion.div
            ref={besidePane}
            data-comment-beside=""
            inert={!besideOn}
            aria-hidden={!besideOn || undefined}
            className={activitySurface}
            style={{ width: beside.width, opacity: beside.opacity, visibility: beside.visibility }}
          >
            {/* Kept as it was while it fades out, a comment just sent with it. */}
            {commentComposer(true, besideSession)}
          </motion.div>
        )}
      </div>
    );
  return (
    <section
      aria-label="Task history"
      data-task-timeline=""
      className="mt-8 touch-pan-y"
      ref={sectionRef}
      {...swipe.handlers}
    >
      {tabs}
      <Collapse open={tab !== null} contentKey={shown} onRest={setLaidOut}>
        {panels}
      </Collapse>
    </section>
  );
}

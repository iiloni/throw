import {
  type Comment,
  type CommentReaction,
  type Mentionable,
  withMentionNames,
} from '@throw/shared';
import {
  CloudUpload,
  Copy,
  PanelRightClose,
  Pencil,
  PenLine,
  Reply,
  SmilePlus,
  Trash2,
  UserRound,
} from 'lucide-react';
import {
  AnimatePresence,
  cancelFrame,
  frame,
  motion,
  useIsPresent,
  useMotionValue,
  useReducedMotion,
} from 'motion/react';
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { toast } from 'sonner';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { LazyDescriptionEditor } from '@/components/DescriptionEditor/LazyDescriptionEditor';
import { Hint } from '@/components/Hint/Hint';
import { IconButton } from '@/components/IconButton/IconButton';
import { ariaShortcut, ShortcutKeys } from '@/components/KeyboardShortcuts/Keys';
import { FileList } from '@/components/TaskFiles/TaskFiles';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { addFiles } from '@/lib/attachFiles';
import type { TaskAttachment } from '@/lib/attachments';
import { blockText } from '@/lib/blockText';
import { canonicalJson } from '@/lib/canonicalJson';
import { copyText } from '@/lib/clipboard';
import { signedInUserId } from '@/lib/collections';
import { deleteComment, editComment } from '@/lib/comments';
import { haptics } from '@/lib/haptics';
import { useDesktop } from '@/lib/media';
import { useAgent, useAgentLooksKey, useMentionNames } from '@/lib/mentionables';
import { animateSteadySpring, curves, springs, stopSteady } from '@/lib/motion';
import type { TimelineItem } from '@/lib/timeline';
import { cn } from '@/lib/utils';
import { CommentComposer } from './CommentComposer';
import { CommentReactions, ReactionTray } from './CommentReactions';
import { ReplyQuote } from './CommentReply';
import { hasCommentText, relativeTime, relativeTimeChange } from './history';
import { author, commentSurface, fullTime, speaker } from './timelineParts';

/** How far an arriving comment settles, as `Collapse`'s content does. */
const SETTLE = 10;
/** A leaving comment clears out quickly, so its room closes on an empty space. */
const leave = { duration: 0.16, ease: curves.enter.ease };

/** How long ago the server received it, kept current; the exact time is in its hint. */
function RelativeTime({ at }: { at: string }) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const wait = relativeTimeChange(at, now);
    if (wait === null) return;
    const timer = setTimeout(() => setNow(new Date()), wait + 50);
    return () => clearTimeout(timer);
  }, [at, now]);
  return (
    <Hint label={`${fullTime(at)}, when it synced`} describe>
      <time dateTime={at} className="whitespace-nowrap">
        {relativeTime(at, now)}
      </time>
    </Hint>
  );
}

/** How long a swap keeps the pane scrolled to it: its spring, and a keyboard rising after it. */
const REVEAL_MS = 900;
const leaveEasing = `cubic-bezier(${curves.enter.ease.join(',')})`;

/**
 * How far the pane must scroll for `element`'s foot to clear whatever covers the pane's foot
 * (a phone's dock declares itself as the pane's bottom scroll padding; the keyboard shortens
 * the pane), without taking its head above the pane's top.
 */
function revealDistance(element: HTMLElement, area: HTMLElement) {
  const style = getComputedStyle(area);
  const pane = area.getBoundingClientRect();
  const top = pane.top + (Number.parseFloat(style.scrollPaddingTop) || 0) + 12;
  const bottom = pane.bottom - (Number.parseFloat(style.scrollPaddingBottom) || 0) - 12;
  const box = element.getBoundingClientRect();
  return Math.min(box.bottom - bottom, box.top - top);
}

const keyboardInset = () =>
  Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--keyboard')) || 0;

/**
 * How quickly a reveal takes up a sudden change, such as the dock's undo and redo appearing
 * over the pane's foot: settled within the swap's own spring.
 */
const REVEAL_EASE_MS = (springs.pane.visualDuration * 1000) / 4;

/**
 * Shows one of several contents, named by `swapKey`, on one surface (`className`) that
 * springs from the old content's height to the new one's: the new content fades in as a
 * snapshot of the old fades out over it, so the surface itself is seen to grow or shrink.
 * What shows first stays still. A swap to `reveal`ing content keeps it scrolled into view as
 * it grows and while a keyboard comes up under it. Typing hands the height straight back to
 * the content, so text written while the spring runs is never clipped.
 */
function Swap({
  swapKey,
  reveal = false,
  className,
  children,
}: {
  swapKey: string;
  reveal?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  const box = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  // The room's height while a swap springs it, written straight to the box so the frame
  // that swaps the content already holds the old height. Otherwise the content's own.
  const room = useMotionValue(0);
  const measured = useRef<number>(undefined);
  const springing = useRef(false);
  const [first] = useState(swapKey);
  const shown = useRef(swapKey);
  // The old content as it was painted, taken before React replaces it, to fade out on top.
  const ghost = useRef<HTMLElement | null>(null);
  const stopRevealing = useRef<() => void>(undefined);
  if (shown.current !== swapKey && !ghost.current && content.current && !reducedMotion)
    ghost.current = content.current.cloneNode(true) as HTMLElement;
  const release = useCallback(() => {
    springing.current = false;
    box.current?.style.removeProperty('height');
    box.current?.style.removeProperty('overflow');
  }, []);
  // By painted frames: the editor swapped in takes a frame or two to mount, which would
  // otherwise come out of the start of the spring.
  const spring = useCallback(() => {
    if (measured.current !== undefined)
      animateSteadySpring(room, measured.current, springs.pane).then(release);
  }, [room, release]);
  const settle = useCallback(() => {
    cancelFrame(spring);
    stopSteady(room);
    release();
  }, [room, spring, release]);
  useLayoutEffect(() => {
    const element = content.current;
    // Only a swap measures here. Reading the layout on any other render (a tab switch above)
    // would lay out the pane before `Collapse` holds its height, and clamp the pane's scroll.
    if (!element || shown.current === swapKey) return;
    shown.current = swapKey;
    const old = ghost.current;
    ghost.current = null;
    const from = measured.current;
    const animate = !reducedMotion && from !== undefined;
    // The box holds the old height before the new content is measured: Firefox clamps the
    // pane's scroll at that layout, taking a shrink off it in one frame.
    if (animate && box.current) {
      // Picks up from where a spring still running has got to.
      if (!springing.current) room.jump(from);
      box.current.style.overflow = 'clip';
      box.current.style.height = `${room.get()}px`;
    }
    const to = element.offsetHeight;
    measured.current = to;
    if (!animate || Math.abs(from - to) < 1) settle();
    else {
      springing.current = true;
      stopSteady(room);
      // Sets off once a frame has drawn the old height, as Motion does for a height of `auto`: a
      // comment posted opens its room as the composer folds, and a fold a frame ahead of it leaves
      // the thread too short to stay scrolled where it is, which drops the comments above (THR-434).
      frame.postRender(spring);
    }
    if (old && box.current && typeof old.animate === 'function') {
      for (const node of [old, ...old.querySelectorAll('[id], [contenteditable]')]) {
        node.removeAttribute('id');
        node.removeAttribute('contenteditable');
      }
      old.inert = true;
      old.setAttribute('aria-hidden', 'true');
      old.dataset.swapGhost = '';
      Object.assign(old.style, { position: 'absolute', inset: '0 0 auto', pointerEvents: 'none' });
      box.current.append(old);
      const fading = old.animate([{ opacity: 1 }, { opacity: 0 }], {
        duration: leave.duration * 1000,
        easing: leaveEasing,
        fill: 'forwards',
      });
      fading.finished.then(
        () => old.remove(),
        () => old.remove(),
      );
    }
    stopRevealing.current?.();
    stopRevealing.current = undefined;
    if (!reveal || !box.current) return;
    const target = box.current;
    const area = target.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
    if (!area) return;
    // The editor's own caret keeping waits, so the two never pull the pane apart.
    area.dataset.revealing = '';
    const started = performance.now();
    let last = started;
    let keyboard = keyboardInset();
    let following = requestAnimationFrame(function follow(now) {
      // A panel closing around it is on its way out, not to be scrolled to.
      if (target.closest('[inert]')) return stopRevealing.current?.();
      const by = revealDistance(target, area);
      // The keyboard is followed as it moves, as the page rides it in native apps; the rest
      // (the surface growing, toolbars appearing) is eased in rather than jumped to.
      const inset = keyboardInset();
      const along = Math.min(Math.max(by, 0), Math.max(inset - keyboard, 0));
      keyboard = inset;
      if (by > 0.5)
        area.scrollTop += along + (by - along) * (1 - Math.exp(-(now - last) / REVEAL_EASE_MS));
      last = now;
      if (now - started < REVEAL_MS || springing.current) following = requestAnimationFrame(follow);
      else stopRevealing.current?.();
    });
    // The reader's own scroll ends it.
    const stop = () => stopRevealing.current?.();
    area.addEventListener('wheel', stop, { once: true, passive: true });
    area.addEventListener('touchstart', stop, { once: true, passive: true });
    stopRevealing.current = () => {
      cancelAnimationFrame(following);
      delete area.dataset.revealing;
      area.removeEventListener('wheel', stop);
      area.removeEventListener('touchstart', stop);
      stopRevealing.current = undefined;
    };
  });
  useEffect(
    () =>
      room.on('change', (value) => {
        if (springing.current && box.current) box.current.style.height = `${value}px`;
      }),
    [room],
  );
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const height = element.offsetHeight;
      // Told of the content a swap has just measured, too.
      if (height === measured.current) return;
      measured.current = height;
      if (springing.current) spring();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [spring]);
  useLayoutEffect(
    () => () => {
      settle();
      stopRevealing.current?.();
      for (const old of box.current?.querySelectorAll('[data-swap-ghost]') ?? []) old.remove();
    },
    [settle],
  );
  return (
    <div
      ref={box}
      // Once typing starts, the editor keeps its caret in view itself.
      onInputCapture={() => {
        settle();
        stopRevealing.current?.();
      }}
      // The content's own height is where a springing box comes to rest (`revealPosted`).
      data-swap=""
      className={cn('relative', className)}
    >
      <div ref={content} data-swap-content="" className="flow-root">
        <motion.div
          key={swapKey}
          initial={swapKey === first && shown.current === first ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={reducedMotion ? curves.fade : curves.enter}
        >
          {children}
        </motion.div>
      </div>
    </div>
  );
}

function Avatar({ comment, agent }: { comment: Comment; agent: Mentionable | null }) {
  const own = comment.userId !== null && comment.userId === signedInUserId;
  // An agent's comment wears its agent's mark (THR-201).
  if (comment.viaTokenName)
    return <AgentAvatar agent={agent} className={cn(comment.userId === null && 'opacity-60')} />;
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full [&_svg]:size-3.5',
        own ? 'bg-brand/15 text-brand-link' : 'bg-foreground/[0.08] text-muted-foreground',
        comment.userId === null && 'opacity-60',
      )}
    >
      <UserRound />
    </span>
  );
}

/**
 * Who wrote an agent's comment: the agent, in its color (THR-201). The token it came through,
 * when that is named otherwise, is the badge's hint, as the history's mark has it; a touch
 * screen has no hints, so a tap spells it out beside the badge. Before the device knows the
 * agent, the token's name.
 */
function AgentPill({ agent, tokenName }: { agent: Mentionable | null; tokenName: string }) {
  const [named, setNamed] = useState(false);
  const reducedMotion = useReducedMotion();
  const nameId = useId();
  const pill = cn(
    'inline-flex min-w-0 max-w-full items-center rounded-full px-2 py-px font-medium text-[0.6875rem] leading-4',
    agent?.color ? 'bg-tint text-tint-accent' : 'bg-foreground/[0.06]',
  );
  if (!agent || agent.name === tokenName)
    return (
      <span data-color={agent?.color ?? undefined} className={pill}>
        <span className="truncate">{agent ? agent.name : `via ${tokenName}`}</span>
      </span>
    );
  const via = `Via ${tokenName}`;
  return (
    <>
      <Hint label={via} describe>
        <button
          type="button"
          data-color={agent.color ?? undefined}
          aria-expanded={named}
          aria-controls={named ? nameId : undefined}
          onClick={() => {
            haptics.toggle();
            setNamed(!named);
          }}
          className={cn(
            pill,
            'relative outline-none after:absolute after:-inset-2 focus-visible:ring-2 focus-visible:ring-ring/60 pointer-fine:after:hidden',
          )}
        >
          <span className="truncate">{agent.name}</span>
        </button>
      </Hint>
      <AnimatePresence initial={false}>
        {named && (
          <motion.span
            id={nameId}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={reducedMotion ? curves.fade : springs.snappy}
            className="min-w-0 truncate"
          >
            {via}
          </motion.span>
        )}
      </AnimatePresence>
    </>
  );
}

/**
 * Whether a right click on a comment is for the browser's own menu: on a link, or on text
 * selected in it, where copying or opening the link is what is wanted.
 */
function wantsNativeMenu(event: React.MouseEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest('a[href]')) return true;
  if (touched(event.currentTarget)) return false;
  const selection = window.getSelection();
  return (
    selection !== null &&
    !selection.isCollapsed &&
    selection.toString().trim() !== '' &&
    selection.containsNode(event.currentTarget, true)
  );
}

/**
 * Which pointer last came to a comment, kept on its card (`data-pointer`): a tablet with a mouse
 * and a laptop with a touch screen have both, so the device cannot say. A finger's hold opens the
 * menu, so the text under it is not selectable; a mouse still selects it. Written to the element
 * rather than to state, so a touch that only scrolls past redraws nothing.
 */
function followPointer(event: React.PointerEvent<HTMLElement>) {
  event.currentTarget.dataset.pointer = event.pointerType === 'mouse' ? 'mouse' : 'touch';
}
const touched = (card: HTMLElement) => card.dataset.pointer === 'touch';

/** What a finger taps in a comment rather than reads, where a hold opens no menu. */
const leavesHold = (target: Element) =>
  target.closest('a[href], button, img, input, .mention, .task-ref') !== null;

async function copyComment(text: string) {
  try {
    await copyText(text);
    toast('Comment copied');
  } catch {
    toast('Could not copy the comment');
  }
}

/**
 * One comment. Its author edits it in place: the text gives way to the editor on the same
 * card, and the card springs between their heights.
 */
const CommentCard = memo(function CommentCard({
  comment,
  pending,
  reactions,
  replyTarget,
  files,
  canAttach,
  onReply,
}: {
  comment: Comment;
  pending: boolean;
  /** Its reactions, or null where the server keeps none (ADR 0003), which hides them. */
  reactions: readonly CommentReaction[] | null;
  /** The comment it replies to, null if that is gone, or undefined for a plain comment. */
  replyTarget: Comment | null | undefined;
  files: readonly TaskAttachment[];
  /** Whether its author can add files as they edit it. */
  canAttach: boolean;
  /** Starts a reply to it; absent where the server takes no replies. */
  onReply?: (commentId: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const desktop = useDesktop();
  const pickerOpener = useRef<HTMLElement | null>(null);
  const own = comment.userId !== null && comment.userId === signedInUserId;
  // Reacting needs the comment on the server, which a pending one may never reach.
  const canReact = reactions !== null && !pending && !editing && !deleting;
  // Once there are reactions, the row's own button adds one; the header's stands in before.
  const headerReact = canReact && reactions.length === 0;
  const canReply = onReply !== undefined && !editing && !deleting;
  const actions = (own && !editing && !deleting) || headerReact || canReply;
  // Mentions show their participants' names now, whatever they were written with.
  const names = useMentionNames(comment.workspaceId);
  const agent = useAgent(comment.workspaceId, comment.viaAgentId);
  const body = useMemo(() => withMentionNames(comment.body, names), [comment.body, names]);
  const looks = useAgentLooksKey(comment.workspaceId);
  // A mouse finds the header's actions on hover, at the comment's top: a right click anywhere
  // on a long one offers them where it is read (THR-282). A finger holds the comment for them
  // (THR-323), and can copy its text there, since its hold no longer selects any.
  const ownActions = own && !editing && !deleting;
  const menu = canReply || canReact || ownActions;
  const text = useMemo(() => blockText(body), [body]);
  const copyable = !editing && text !== '';
  const [byTouch, setByTouch] = useState(false);
  const canCopy = copyable && byTouch;
  const article = (
    <article
      aria-label={`${speaker(comment, agent?.name)} commented`}
      className={cn(
        commentSurface,
        'group/comment px-3.5 pt-2.5 pb-3 transition-shadow duration-200 sm:px-4',
        editing && 'focus-within:ring-ring/45',
      )}
      onPointerEnter={followPointer}
      onPointerDown={followPointer}
      onContextMenuCapture={(event) => {
        const touch = touched(event.currentTarget);
        if (wantsNativeMenu(event) || (!menu && !touch)) event.stopPropagation();
        else setByTouch(touch);
      }}
    >
      <div className="flex min-h-7 items-center gap-2.5">
        <Avatar comment={comment} agent={agent} />
        <p className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-muted-foreground text-xs">
          {/* An agent's badge says who; the person behind it is named unless that is the reader. */}
          {!(comment.viaTokenName && own) && (
            <span className="font-medium text-[0.8125rem] text-foreground">
              {author(comment.userId)}
            </span>
          )}
          {comment.viaTokenName && <AgentPill agent={agent} tokenName={comment.viaTokenName} />}
          <span aria-hidden className="text-muted-foreground/60">
            ·
          </span>
          {pending ? (
            <span className="inline-flex items-center gap-1">
              <CloudUpload aria-hidden className="size-3" />
              Pending sync
            </span>
          ) : (
            <RelativeTime at={comment.createdAt!} />
          )}
          {comment.editedAt && <span>· Edited</span>}
        </p>
        {actions && (
          <span
            className={cn(
              // A mouse finds them on the comment it points at; a finger always sees them, at a
              // size it can hit.
              '-my-1 -mr-1.5 flex shrink-0 transition-opacity duration-150 pointer-coarse:-my-2',
              'pointer-fine:opacity-0 pointer-fine:group-hover/comment:opacity-100 pointer-fine:group-focus-within/comment:opacity-100',
              // An open picker keeps the button that opened it in sight.
              picking && 'pointer-fine:opacity-100',
            )}
          >
            {canReply && (
              <IconButton
                label="Reply"
                className="text-muted-foreground hover:text-foreground pointer-coarse:size-10 [&_svg]:size-3.5"
                onClick={() => {
                  setPicking(false);
                  onReply(comment.id);
                }}
              >
                <Reply />
              </IconButton>
            )}
            {headerReact && (
              <IconButton
                label="Add reaction"
                aria-expanded={picking}
                data-reaction-trigger=""
                className="text-muted-foreground hover:text-foreground pointer-coarse:size-10 [&_svg]:size-3.5"
                onClick={(event) => {
                  pickerOpener.current = event.currentTarget;
                  setPicking((open) => !open);
                }}
              >
                <SmilePlus />
              </IconButton>
            )}
            {own && !editing && !deleting && (
              <>
                <IconButton
                  label="Edit comment"
                  className="text-muted-foreground hover:text-foreground pointer-coarse:size-10 [&_svg]:size-3.5"
                  onClick={() => {
                    setPicking(false);
                    setEditing(true);
                  }}
                >
                  <Pencil />
                </IconButton>
                <IconButton
                  label="Delete comment"
                  className="text-muted-foreground hover:text-destructive pointer-coarse:size-10 [&_svg]:size-3.5"
                  onClick={() => {
                    setPicking(false);
                    setDeleting(true);
                  }}
                >
                  <Trash2 />
                </IconButton>
              </>
            )}
          </span>
        )}
      </div>
      {replyTarget !== undefined && <ReplyQuote target={replyTarget} />}
      <Swap swapKey={editing ? 'edit' : 'view'} reveal={editing}>
        <div className="pt-1.5">
          {editing ? (
            <CommentComposer
              bare
              initialContent={body}
              taskId={comment.taskId}
              mentionsIn={comment.workspaceId}
              attachTo={
                canAttach
                  ? { draft: `edit:${comment.id}`, workspaceId: comment.workspaceId }
                  : undefined
              }
              hasFiles={files.length > 0}
              onSave={(body, added) => {
                editComment(comment.id, body);
                haptics.success();
                void addFiles(comment.taskId, added, comment.id);
                setEditing(false);
              }}
              onCancel={() => setEditing(false)}
            />
          ) : !hasCommentText(comment.body) ? (
            files.length === 0 && <p className="text-muted-foreground text-sm">No text</p>
          ) : (
            <div className="comment-body">
              <LazyDescriptionEditor
                // The server's copy has the same text with its keys reordered: it keeps the editor.
                key={`${looks}|${canonicalJson(body)}`}
                initialContent={body}
                referencesFor={comment.taskId}
                mentionsIn={comment.workspaceId}
              />
            </div>
          )}
        </div>
      </Swap>
      {files.length > 0 && (
        <div className="pt-2.5">
          <FileList files={files} canChange={own} label="Attached files" />
        </div>
      )}
      {reactions !== null && !pending && (
        <CommentReactions
          commentId={comment.id}
          reactions={reactions}
          desktop={desktop}
          picking={canReact && desktop && picking}
          onPicking={setPicking}
          returnFocus={pickerOpener}
        />
      )}
      {reactions !== null && !desktop && (
        <Swap swapKey={canReact && picking ? 'picking' : 'none'} reveal={picking}>
          {canReact && picking && (
            <ReactionTray
              commentId={comment.id}
              reactions={reactions}
              onClose={() => setPicking(false)}
            />
          )}
        </Swap>
      )}
      {own && (
        <Swap swapKey={deleting ? 'confirm' : 'none'} reveal={deleting}>
          {deleting && (
            <div className="mt-2.5 flex flex-wrap items-center justify-end gap-1 border-foreground/[0.08] border-t pt-2">
              <p className="min-h-8 basis-full content-center text-muted-foreground text-xs">
                Delete this comment?
              </p>
              <Button variant="ghost" size="sm" onClick={() => setDeleting(false)}>
                Keep comment
              </Button>
              <Button
                variant="ghost"
                size="sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                onClick={() => {
                  try {
                    deleteComment(comment.id);
                    haptics.warning();
                  } catch {
                    setError('Could not delete this comment. Try again.');
                  }
                }}
              >
                Delete comment
              </Button>
            </div>
          )}
        </Swap>
      )}
      {error && (
        <p role="alert" className="mt-1 text-destructive text-sm">
          {error}
        </p>
      )}
    </article>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger
        asChild
        disabled={!menu && !copyable}
        leavesHold={leavesHold}
        // A mouse selects the text, and so does a finger while the comment is edited.
        className={cn(
          'select-auto [&_a]:[-webkit-touch-callout:default]',
          !editing &&
            'data-[pointer=touch]:select-none pointer-coarse:not-data-[pointer=mouse]:select-none',
        )}
      >
        {article}
      </ContextMenuTrigger>
      <ContextMenuContent
        aria-label="Comment actions"
        data-comment-menu={comment.id}
        // React passes its touches on to the task's tabs, which it is drawn over.
        data-no-swipe=""
        // Focus stays where it was rather than going back to the comment, which would scroll a
        // long one to its top.
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        {(canReply || canReact || canCopy) && (
          <ContextMenuGroup>
            {canReply && (
              <ContextMenuItem onSelect={() => onReply(comment.id)}>
                <Reply />
                Reply
              </ContextMenuItem>
            )}
            {canReact && (
              <ContextMenuItem
                onSelect={() => {
                  // The picker opens at the comment's foot; closing it leaves focus alone.
                  pickerOpener.current = null;
                  setPicking(true);
                }}
              >
                <SmilePlus />
                Add reaction
              </ContextMenuItem>
            )}
            {canCopy && (
              <ContextMenuItem onSelect={() => void copyComment(text)}>
                <Copy />
                Copy text
              </ContextMenuItem>
            )}
          </ContextMenuGroup>
        )}
        {ownActions && (
          <ContextMenuGroup>
            {(canReply || canReact || canCopy) && <ContextMenuSeparator />}
            <ContextMenuItem
              onSelect={() => {
                setPicking(false);
                setEditing(true);
              }}
            >
              <Pencil />
              Edit comment
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              onSelect={() => {
                setPicking(false);
                setDeleting(true);
              }}
            >
              <Trash2 />
              Delete comment
            </ContextMenuItem>
          </ContextMenuGroup>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});

/**
 * A comment's place in the list. One posted, synced in or deleted while the list is showing
 * opens or folds its room as its card fades; those already there when it opens stay still.
 */
function CommentItem({
  id,
  arrive,
  replyingTo,
  children,
}: {
  id: string;
  arrive: boolean;
  /** The comment being answered beside the thread, marked so it is found at a glance. */
  replyingTo: boolean;
  children: ReactNode;
}) {
  const present = useIsPresent();
  const reducedMotion = useReducedMotion();
  const [moving, setMoving] = useState(arrive);
  if (!present && !moving) setMoving(true);
  return (
    <motion.li
      id={`history-${id}`}
      data-reply-target={replyingTo ? '' : undefined}
      tabIndex={-1}
      inert={!present}
      initial={
        arrive ? (reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0, y: SETTLE }) : false
      }
      animate={{
        height: 'auto',
        opacity: 1,
        y: 0,
        transition: reducedMotion
          ? curves.fade
          : { height: springs.pane, default: { ...curves.enter, delay: 0.06 } },
      }}
      exit={
        reducedMotion
          ? { opacity: 0, transition: curves.fade }
          : {
              height: 0,
              opacity: 0,
              y: SETTLE / 2,
              transition: { height: { ...curves.fold, delay: 0.1 }, default: leave },
            }
      }
      onAnimationComplete={() => present && setMoving(false)}
      // Clipped only while its room changes, so a focus ring shows at rest.
      style={{ overflow: moving ? 'clip' : undefined }}
      className="scroll-m-6 rounded-2xl outline-none [overflow-wrap:anywhere] focus:ring-2 focus:ring-ring/60 [&[data-reply-target]>div>article]:ring-brand/45"
    >
      {/* The gap below sits inside the item, so it opens and folds with the comment. */}
      <div className="pb-2">{children}</div>
    </motion.li>
  );
}

type CommentEntry = Extract<TimelineItem, { type: 'comment' }>;
const noReactions: CommentReaction[] = [];
const noFiles: readonly TaskAttachment[] = [];

/**
 * The task's comments in server order. `reactions` are the task's comment reactions, or null
 * where the server keeps none, which leaves reactions out.
 */
export function CommentList({
  comments,
  loading,
  files = noFiles,
  canAttach = false,
  reactions = null,
  onReply,
  replyingTo = null,
}: {
  comments: CommentEntry[];
  loading: boolean;
  /** The files of all of these comments. */
  files?: readonly TaskAttachment[];
  canAttach?: boolean;
  reactions?: readonly CommentReaction[] | null;
  /** Starts a reply to a comment; absent where the server takes no replies. */
  onReply?: (commentId: string) => void;
  /** The comment answered by one being written beside the thread (THR-254). */
  replyingTo?: string | null;
}) {
  const byId = useMemo(
    () => new Map(comments.map((item) => [item.id, item.comment] as const)),
    [comments],
  );
  const byComment = useMemo(() => {
    const map = new Map<string, CommentReaction[]>();
    for (const reaction of reactions ?? []) {
      const list = map.get(reaction.commentId);
      if (list) list.push(reaction);
      else map.set(reaction.commentId, [reaction]);
    }
    return map;
  }, [reactions]);
  const filesOf = useMemo(() => {
    const map = new Map<string, TaskAttachment[]>();
    for (const file of files) {
      if (!file.commentId) continue;
      const list = map.get(file.commentId);
      if (list) list.push(file);
      else map.set(file.commentId, [file]);
    }
    return map;
  }, [files]);
  // Comments already on the device appear with the list; only later ones arrive.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!loading) setSettled(true);
  }, [loading]);
  return (
    <ol>
      <AnimatePresence initial={false}>
        {comments.map((item) => (
          <CommentItem
            key={item.id}
            id={item.id}
            arrive={settled}
            replyingTo={item.id === replyingTo}
          >
            <CommentCard
              comment={item.comment}
              pending={item.pending}
              reactions={reactions === null ? null : (byComment.get(item.id) ?? noReactions)}
              replyTarget={
                item.comment.replyToId ? (byId.get(item.comment.replyToId) ?? null) : undefined
              }
              files={filesOf.get(item.id) ?? noFiles}
              canAttach={canAttach}
              onReply={onReply}
            />
          </CommentItem>
        ))}
      </AnimatePresence>
    </ol>
  );
}

/**
 * The prompt to write a comment, which opens into the composer in its place; posting or
 * cancelling folds it back. A comment written beside the thread (THR-254) leaves a note here
 * that brings it back below the thread.
 */
export function CommentPrompt({
  composing,
  hasDraft,
  onCompose,
  composer,
  beside = false,
  onWriteHere,
}: {
  composing: boolean;
  hasDraft: boolean;
  onCompose: () => void;
  /** A `bare` composer: the prompt's surface is its surface, so the one card grows into it. */
  composer: ReactNode;
  /** The comment is being written in the pane beside the thread rather than here. */
  beside?: boolean;
  /** Collapses the pane beside the thread and writes the comment here again. */
  onWriteHere?: () => void;
}) {
  const away = composing && beside;
  return (
    <Swap
      swapKey={away ? 'beside' : composing ? 'compose' : 'prompt'}
      reveal={composing && !beside}
      className={cn(
        commentSurface,
        'transition-shadow duration-200',
        composing && !beside && 'focus-within:ring-ring/45',
      )}
    >
      {away ? (
        <button
          type="button"
          data-comment-beside-note=""
          aria-keyshortcuts={ariaShortcut('commentBeside')}
          className="flex min-h-12 w-full items-center gap-2.5 rounded-2xl px-3.5 text-left text-muted-foreground text-sm outline-none transition-colors hover:bg-foreground/[0.035] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset sm:px-4"
          onClick={onWriteHere}
        >
          <span
            aria-hidden
            className="flex size-6 shrink-0 items-center justify-center rounded-full bg-brand/15 text-brand-link [&_svg]:size-3.5"
          >
            <PanelRightClose />
          </span>
          Writing beside the comments
          <span className="sr-only">. Write it here instead</span>
          <ShortcutKeys
            id="commentBeside"
            spoken={false}
            className="ml-auto hidden pointer-fine:inline-flex"
          />
        </button>
      ) : composing ? (
        <div className="px-3.5 pt-3 pb-2 sm:px-4">{composer}</div>
      ) : (
        <button
          type="button"
          aria-keyshortcuts={ariaShortcut('taskComment')}
          className="flex min-h-12 w-full items-center gap-2.5 rounded-2xl px-3.5 text-left text-foreground/80 text-sm outline-none transition-colors hover:bg-foreground/[0.035] hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset sm:px-4"
          onClick={onCompose}
        >
          <span
            aria-hidden
            className="relative flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] [&_svg]:size-3.5"
          >
            <PenLine />
            {hasDraft && (
              <span className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-brand" />
            )}
          </span>
          {hasDraft ? 'Resume comment draft' : 'Write a comment…'}
          {/* The open task's key for this, where there is a keyboard to press it on. */}
          <ShortcutKeys
            id="taskComment"
            spoken={false}
            className="ml-auto hidden pointer-fine:inline-flex"
          />
        </button>
      )}
    </Swap>
  );
}

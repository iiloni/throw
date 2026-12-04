import {
  type CommentReaction,
  groupReactions,
  QUICK_REACTIONS,
  type ReactionGroup,
} from '@throw/shared';
import { SmilePlus } from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { type ReactNode, type Ref, type RefObject, useMemo, useState } from 'react';
import { Hint } from '@/components/Hint/Hint';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useBackHandler } from '@/lib/backButton';
import { signedInUserId } from '@/lib/collections';
import { toggleReaction } from '@/lib/comments';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { author } from './timelineParts';

/** What each quick reaction is called, for screen readers and the picker's hints. */
export const REACTION_NAMES: Record<(typeof QUICK_REACTIONS)[number], string> = {
  '👍': 'Thumbs up',
  '👀': 'Eyes',
  '❤️': 'Heart',
  '🎉': 'Party',
  '🚀': 'Rocket',
  '😄': 'Smile',
  '🤔': 'Thinking',
  '✅': 'Done',
};
const nameOf = (emoji: string) => REACTION_NAMES[emoji as keyof typeof REACTION_NAMES] ?? emoji;

/**
 * Who reacted, as the comment header names people: the person (`You`), or the token they
 * reacted through (`via Throw Orchestrator`), so an agent's acknowledgement reads as its own.
 */
export function reactorName(reaction: CommentReaction) {
  if (reaction.viaTokenName === null) return author(reaction.userId);
  return reaction.userId === signedInUserId
    ? `via ${reaction.viaTokenName}`
    : `${author(reaction.userId)} via ${reaction.viaTokenName}`;
}

export const reactorsOf = (group: ReactionGroup) => [...new Set(group.reactions.map(reactorName))];

function react(commentId: string, emoji: string) {
  try {
    if (toggleReaction(commentId, emoji)) haptics.success();
    else haptics.toggle();
  } catch {
    // The comment went (deleted, or its task purged) as the reaction was picked.
  }
}

const pill =
  'inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs ring-1 ring-inset outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60 pointer-coarse:h-8 pointer-coarse:px-2.5';
const resting =
  'bg-foreground/[0.04] text-muted-foreground ring-foreground/[0.08] hover:bg-foreground/[0.07] hover:text-foreground';
const active = 'bg-brand/12 text-brand-link ring-brand/35 hover:bg-brand/18';

/**
 * One item of the row. It pops in, shrinks away when it goes (popped out of the flow, so the
 * items after it slide into its place at once), and slides when one before it comes or goes.
 * A leaving item is inert, so a second tap cannot land on it.
 */
function RowItem({ children, ref }: { children: ReactNode; ref?: Ref<HTMLSpanElement> }) {
  const reducedMotion = useReducedMotion();
  const present = useIsPresent();
  return (
    <motion.span
      // `popLayout` lifts a leaving item out of the flow through this ref. Without it the
      // item keeps its room while it fades, and the rest only slide once it has gone.
      ref={ref}
      layout={reducedMotion ? false : 'position'}
      inert={!present}
      initial={reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.6 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={
        reducedMotion
          ? { opacity: 0, transition: curves.fade }
          : {
              opacity: 0,
              scale: 0.6,
              transition: { default: springs.snappy, opacity: curves.fade },
            }
      }
      transition={reducedMotion ? curves.fade : { default: springs.bouncy, layout: springs.smooth }}
      className="inline-flex"
    >
      {children}
    </motion.span>
  );
}

/** One emoji with its count: pressed while the person has reacted with it, and a tap toggles. */
function ReactionPill({
  commentId,
  group,
  ref,
}: {
  commentId: string;
  group: ReactionGroup;
  ref?: Ref<HTMLSpanElement>;
}) {
  const count = group.reactions.length;
  const reactors = reactorsOf(group);
  return (
    <RowItem ref={ref}>
      <Hint label={`Reacted with ${group.emoji}: ${reactors.join(', ')}`} describe>
        <button
          type="button"
          aria-pressed={!!group.mine}
          aria-label={`${nameOf(group.emoji)}, ${count} ${count === 1 ? 'reaction' : 'reactions'}`}
          className={cn(pill, group.mine ? active : resting)}
          onClick={() => react(commentId, group.emoji)}
        >
          <span aria-hidden className="text-sm leading-none">
            {group.emoji}
          </span>
          <span aria-hidden className="font-medium tabular-nums">
            {count}
          </span>
        </button>
      </Hint>
    </RowItem>
  );
}

/** The quick set: a tap puts the emoji on (or takes the person's own off) and closes. */
function QuickReactions({
  commentId,
  groups,
  onPicked,
  fill = false,
}: {
  commentId: string;
  groups: ReactionGroup[];
  onPicked: () => void;
  /** Spread across the card's width in one row, as a phone shows it. */
  fill?: boolean;
}) {
  return (
    <fieldset
      aria-label="Reactions"
      className={cn(
        'm-0 min-w-0 border-0 p-0',
        fill ? 'grid grid-cols-8 gap-0.5' : 'flex flex-wrap gap-1',
      )}
    >
      {QUICK_REACTIONS.map((emoji) => {
        const mine = !!groups.find((group) => group.emoji === emoji)?.mine;
        return (
          <Hint key={emoji} label={REACTION_NAMES[emoji]}>
            <button
              type="button"
              aria-label={REACTION_NAMES[emoji]}
              aria-pressed={mine}
              className={cn(
                'flex items-center justify-center rounded-xl text-lg outline-none transition-colors',
                'hover:bg-foreground/[0.07] focus-visible:ring-2 focus-visible:ring-ring/60 active:scale-95',
                fill ? 'h-10 min-w-0' : 'size-9 pointer-coarse:size-10',
                mine && 'bg-brand/12 ring-1 ring-brand/35 ring-inset',
              )}
              onClick={() => {
                react(commentId, emoji);
                onPicked();
              }}
            >
              <span aria-hidden>{emoji}</span>
            </button>
          </Hint>
        );
      })}
    </fieldset>
  );
}

/**
 * The picker a phone opens in place under the comment's reactions: the quick set, and who
 * reacted with what, since a finger has no hover to ask.
 */
export function ReactionTray({
  commentId,
  reactions,
  onClose,
}: {
  commentId: string;
  reactions: readonly CommentReaction[];
  onClose: () => void;
}) {
  useBackHandler(true, onClose);
  const groups = useMemo(() => groupReactions(reactions, signedInUserId), [reactions]);
  return (
    <div className="mt-2 flex flex-col gap-2 border-foreground/[0.08] border-t pt-2">
      <QuickReactions commentId={commentId} groups={groups} onPicked={onClose} fill />
      {groups.length > 0 && (
        <ul
          aria-label="Who reacted"
          className="flex flex-col gap-0.5 text-muted-foreground text-xs"
        >
          {groups.map((group) => (
            <li key={group.emoji} className="flex gap-1.5">
              <span aria-hidden>{group.emoji}</span>
              <span className="sr-only">{nameOf(group.emoji)}:</span>
              <span className="min-w-0">{reactorsOf(group).join(', ')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * A comment's reactions, under its text: one pill per emoji, then a button to add one. On a
 * desktop the quick set opens in a popover at the row's start; on a phone the card opens it
 * in place (`ReactionTray`). `picking` is the card's, since its header also opens the picker
 * while there are no reactions to sit beside.
 */
export function CommentReactions({
  commentId,
  reactions,
  desktop,
  picking,
  onPicking,
  returnFocus,
}: {
  commentId: string;
  reactions: readonly CommentReaction[];
  desktop: boolean;
  picking: boolean;
  onPicking: (open: boolean) => void;
  /** The button that opened the picker, which takes focus back when it closes. */
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const groups = useMemo(() => groupReactions(reactions, signedInUserId), [reactions]);
  const reducedMotion = useReducedMotion();
  const shown = groups.length > 0;
  // Clipped only while its height changes, so a pill popping in is never cut off at rest.
  const [moving, setMoving] = useState(false);
  // The row stays mounted with no reactions, folded to nothing, so the card's height springs
  // as the first reaction arrives and the last one goes rather than jumping.
  const row = (
    <motion.div
      initial={false}
      animate={{ height: shown ? 'auto' : 0 }}
      transition={
        reducedMotion
          ? { duration: 0 }
          : shown
            ? { height: springs.pane }
            : // The last pill starts shrinking before its room folds.
              { height: { ...curves.fold, delay: 0.1 } }
      }
      onAnimationStart={() => setMoving(true)}
      onAnimationComplete={() => setMoving(false)}
      style={{ overflow: moving || !shown ? 'clip' : undefined }}
    >
      <div className="relative flex flex-wrap items-center gap-1 pt-2">
        <AnimatePresence initial={false} mode="popLayout">
          {groups.map((group) => (
            <ReactionPill key={group.emoji} commentId={commentId} group={group} />
          ))}
          {shown && (
            <RowItem key="add">
              <Hint label="Add reaction">
                <button
                  type="button"
                  aria-label="Add reaction"
                  aria-expanded={picking}
                  data-reaction-trigger=""
                  className={cn(pill, resting, 'px-1.5 pointer-coarse:px-2 [&_svg]:size-3.5')}
                  onClick={(event) => {
                    returnFocus.current = event.currentTarget;
                    onPicking(!picking);
                  }}
                >
                  <SmilePlus aria-hidden />
                </button>
              </Hint>
            </RowItem>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
  if (!desktop) return row;
  return (
    <Popover open={picking} onOpenChange={onPicking}>
      <PopoverAnchor asChild>
        <div>{row}</div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        side="bottom"
        aria-label="Add reaction"
        className="w-auto p-1.5"
        // The card's own triggers toggle the picker; Radix would otherwise close and reopen it.
        onInteractOutside={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('[data-reaction-trigger]') === returnFocus.current
          )
            event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          returnFocus.current?.focus();
        }}
      >
        <QuickReactions commentId={commentId} groups={groups} onPicked={() => onPicking(false)} />
      </PopoverContent>
    </Popover>
  );
}

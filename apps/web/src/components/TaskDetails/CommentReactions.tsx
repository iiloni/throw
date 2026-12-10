import {
  type CommentReaction,
  groupReactions,
  type Mentionable,
  QUICK_REACTIONS,
  type ReactionGroup,
} from '@throw/shared';
import { SmilePlus } from 'lucide-react';
import {
  AnimatePresence,
  motion,
  useIsPresent,
  useMotionValue,
  useReducedMotion,
} from 'motion/react';
import {
  Fragment,
  type ReactNode,
  type Ref,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { Hint } from '@/components/Hint/Hint';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { useBackHandler } from '@/lib/backButton';
import { signedInUserId } from '@/lib/collections';
import { toggleReaction } from '@/lib/comments';
import { haptics } from '@/lib/haptics';
import { useMentionables } from '@/lib/mentionables';
import { animateSteady, animateSteadySpring, curves, springs, stopSteady } from '@/lib/motion';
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

/** The agent a reaction was made as, as this device knows it, or null. */
type AgentOf = (reaction: CommentReaction) => Mentionable | null;
const noAgent: AgentOf = () => null;

/**
 * The agents a comment's reactions were made as (THR-237), from the workspace's participants.
 * A reaction from an older server, or one by an agent the device has not heard of, has none.
 */
function useReactionAgents(reactions: readonly CommentReaction[]): AgentOf {
  const workspaceId = reactions.find(({ viaAgentId }) => viaAgentId)?.workspaceId ?? null;
  const list = useMentionables(workspaceId);
  return useCallback(
    ({ viaAgentId }) =>
      (viaAgentId && list.find((item) => item.kind === 'agent' && item.id === viaAgentId)) || null,
    [list],
  );
}

/**
 * Who reacted, as the comment header names people: the person (`You`), or the agent they
 * reacted as (`Reviewer`), so an agent's acknowledgement reads as its own. Before the device
 * knows the agent, the token it came through (`via Throw Orchestrator`).
 */
export function reactorName(reaction: CommentReaction, agent: Mentionable | null = null) {
  if (reaction.viaTokenName === null) return author(reaction.userId);
  const own = reaction.userId === signedInUserId;
  if (agent) return own ? agent.name : `${author(reaction.userId)} via ${agent.name}`;
  return own
    ? `via ${reaction.viaTokenName}`
    : `${author(reaction.userId)} via ${reaction.viaTokenName}`;
}

type Reactor = { key: string; name: string; agent: Mentionable | null };

/**
 * Who a reaction is from, as the server tells them apart: the person, or the agent (or, from
 * an older server, the token) they reacted as. Two agents or people can share a name.
 */
const reactorKey = (reaction: CommentReaction) =>
  reaction.viaTokenName === null
    ? reaction.userId
    : reaction.viaAgentId
      ? `${reaction.userId}:agent:${reaction.viaAgentId}`
      : `${reaction.userId}:token:${reaction.viaTokenName}`;

/** A group's reactors, each once, oldest first. */
export function reactorsOf(group: ReactionGroup, agentOf: AgentOf = noAgent): Reactor[] {
  const reactors = new Map<string, Reactor>();
  for (const reaction of group.reactions) {
    const key = reactorKey(reaction);
    if (reactors.has(key)) continue;
    const agent = agentOf(reaction);
    reactors.set(key, { key, name: reactorName(reaction, agent), agent });
  }
  return [...reactors.values()];
}

const names = (reactors: readonly Reactor[]) => reactors.map(({ name }) => name).join(', ');

/** The marks of the agents among a group's reactors, overlapping, at most three. */
function AgentMarks({ reactors }: { reactors: readonly Reactor[] }) {
  const agents = reactors.flatMap(({ agent }) => (agent ? [agent] : []));
  const shown = agents.filter(
    (agent, index) => agents.findIndex(({ id }) => id === agent.id) === index,
  );
  if (shown.length === 0) return null;
  return (
    <span aria-hidden className="-mr-0.5 flex -space-x-1">
      {shown.slice(0, 3).map((agent) => (
        <AgentAvatar
          key={agent.id}
          agent={agent}
          className="size-4 ring-1 ring-background [&_svg]:size-2.5"
        />
      ))}
    </span>
  );
}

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
  agentOf,
  ref,
}: {
  commentId: string;
  group: ReactionGroup;
  agentOf: AgentOf;
  ref?: Ref<HTMLSpanElement>;
}) {
  const count = group.reactions.length;
  const reactors = reactorsOf(group, agentOf);
  return (
    <RowItem ref={ref}>
      <Hint label={`Reacted with ${group.emoji}: ${names(reactors)}`} describe>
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
          <AgentMarks reactors={reactors} />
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
  const agentOf = useReactionAgents(reactions);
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
              <span className="min-w-0">
                {reactorsOf(group, agentOf).map((reactor, index) => (
                  <Fragment key={reactor.key}>
                    {index > 0 && ', '}
                    <span className="inline-flex items-center gap-1 align-bottom">
                      {reactor.agent && (
                        <AgentAvatar agent={reactor.agent} className="size-4 [&_svg]:size-2.5" />
                      )}
                      {reactor.name}
                    </span>
                  </Fragment>
                ))}
              </span>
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
  const agentOf = useReactionAgents(reactions);
  const reducedMotion = useReducedMotion();
  const shown = groups.length > 0;
  const box = useRef<HTMLDivElement>(null);
  // The row's height while it has reactions and is not moving. The last pill leaves by popping
  // out of the flow, so by the time the row empties it holds only its padding: the fold starts
  // from this instead, or the card would drop most of the way in one frame.
  const rest = useRef(0);
  const running = useRef(false);
  const showing = useRef(shown);
  showing.current = shown;
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      if (showing.current && !running.current) rest.current = element.offsetHeight;
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The row stays mounted with no reactions, folded to nothing, so the card's height springs as
  // the first reaction arrives and folds as the last one fades, rather than jumping. Its height
  // is driven here in numbers only: animating from `auto` would have motion unset the height to
  // measure it, painting the emptied row collapsed for a frame. It runs in the commit that
  // changes the row, before paint, steps by painted frames (mounting a pill and closing the
  // picker would otherwise eat its opening), and clips only while it moves.
  const first = useRef(true);
  const height = useMotionValue(0);
  useLayoutEffect(() => {
    const stop = height.on('change', (value) => {
      if (running.current && box.current) box.current.style.height = `${value}px`;
    });
    return () => {
      stop();
      stopSteady(height);
    };
  }, [height]);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const settle = () => {
      running.current = false;
      element.style.height = shown ? '' : '0px';
      element.style.overflow = shown ? '' : 'clip';
      if (shown) rest.current = element.offsetHeight;
    };
    if (first.current || reducedMotion) {
      first.current = false;
      settle();
      return;
    }
    const from = running.current || shown ? element.getBoundingClientRect().height : rest.current;
    const to = shown ? (element.firstElementChild as HTMLElement).offsetHeight : 0;
    running.current = true;
    element.style.overflow = 'clip';
    element.style.height = `${from}px`;
    height.jump(from);
    // A newer change takes the value over, and this one never settles.
    (shown
      ? animateSteadySpring(height, to, springs.pane)
      : animateSteady(height, to, curves.fold)
    ).then(settle);
  }, [shown, reducedMotion, height]);
  const row = (
    <div ref={box}>
      <div className="relative flex flex-wrap items-center gap-1 pt-2">
        <AnimatePresence initial={false} mode="popLayout">
          {groups.map((group) => (
            <ReactionPill key={group.emoji} commentId={commentId} group={group} agentOf={agentOf} />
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
    </div>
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

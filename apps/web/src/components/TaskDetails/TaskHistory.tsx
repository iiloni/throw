import { type ActivityEntry, descriptionSchema } from '@throw/shared';
import {
  ArchiveRestore,
  ArrowDownUp,
  ArrowRight,
  Bot,
  CircleAlert,
  CornerDownRight,
  Flag,
  GitMerge,
  GitPullRequest,
  Link2,
  type LucideIcon,
  Pencil,
  Plus,
  Scaling,
  Tag,
  TextAlignStart,
  Trash2,
  Type,
  Unlink2,
} from 'lucide-react';
import { AnimatePresence, motion, PresenceContext, useReducedMotion } from 'motion/react';
import { memo, type ReactNode, useEffect, useId, useState } from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { hasPriorityIcon, PriorityIcon, StatusGlyph } from '@/components/Board/glyphs';
import { Hint } from '@/components/Hint/Hint';
import { Button } from '@/components/ui/button';
import { signedInUserId } from '@/lib/collections';
import { haptics } from '@/lib/haptics';
import { useAgent } from '@/lib/mentionables';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import {
  clockTime,
  dayLabel,
  entryLines,
  entrySource,
  type HistoryContext,
  type HistoryKind,
  type HistoryLine,
  historyDays,
  leadLine,
} from './history';
import { author, fullTime } from './timelineParts';

const icons: Record<HistoryKind, LucideIcon> = {
  created: Plus,
  title: Type,
  description: TextAlignStart,
  status: ArrowRight,
  priority: Flag,
  size: Scaling,
  parent: CornerDownRight,
  tag: Tag,
  relation: Link2,
  unlink: Unlink2,
  pull: GitPullRequest,
  merge: GitMerge,
  trash: Trash2,
  restore: ArchiveRestore,
  order: ArrowDownUp,
  field: Pencil,
};

function GithubMark() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden fill="currentColor">
      <path d="M8 0c4.42 0 8 3.58 8 8a8.01 8.01 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27s-1.36.09-2 .27c-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.46-.55.38A8 8 0 0 1 8 0Z" />
    </svg>
  );
}

/** A write's mark on the rail: what it changed, or that it was not all applied. */
export function HistoryNode({
  line,
  context,
}: {
  line: HistoryLine | undefined;
  context: HistoryContext;
}) {
  const kind = line?.kind ?? 'field';
  const status = line?.statusId && kind === 'status' ? context.status(line.statusId) : undefined;
  const Icon = line?.refused ? CircleAlert : icons[kind];
  return (
    <span
      aria-hidden
      data-history-node={line?.refused ? 'refused' : kind}
      data-color={kind === 'merge' ? 'violet' : undefined}
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full [&_svg]:size-3.5',
        line?.refused
          ? 'bg-destructive/12 text-destructive'
          : kind === 'created'
            ? 'bg-brand/15 text-brand-link'
            : kind === 'merge'
              ? 'bg-tint text-tint-accent'
              : 'bg-foreground/[0.07] text-muted-foreground',
      )}
    >
      {!line?.refused && status ? (
        <StatusGlyph category={status.category} color={status.color} />
      ) : !line?.refused && line?.priority && hasPriorityIcon(line.priority) ? (
        <PriorityIcon priority={line.priority} />
      ) : (
        <Icon />
      )}
    </span>
  );
}

/**
 * The mark of what is not a write of the task's own fields: a comment, or a project's setup. As
 * a History node, so the two sit in one rail.
 */
export function PlainHistoryNode({ icon: Icon }: { icon: LucideIcon }) {
  return (
    <span
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-muted-foreground [&_svg]:size-3.5"
    >
      <Icon />
    </span>
  );
}

/** A value as a chip that wraps with the text around it, fainter for one that did not stay. */
function Value({
  children,
  past,
  struck,
  tone,
}: {
  children: ReactNode;
  past?: boolean;
  struck?: boolean;
  tone?: string;
}) {
  return (
    <span
      data-color={tone}
      className={cn(
        'box-decoration-clone rounded-md px-1.5 py-px font-medium text-[0.8125rem]',
        tone
          ? 'bg-tint text-tint-accent'
          : past || struck
            ? 'bg-foreground/[0.035] text-muted-foreground'
            : 'bg-foreground/[0.07] text-foreground',
        struck && 'line-through',
      )}
    >
      {children}
    </span>
  );
}

/** A line of a history entry: its label and values. Also tells what quiet mode holds. */
export function HistoryLineText({ line, as: Tag = 'p' }: { line: HistoryLine; as?: 'p' | 'span' }) {
  const { label, subject, from, to, items, note, refused } = line;
  return (
    <Tag>
      {label && <span>{label} </span>}
      {subject && <span className="font-medium text-foreground/85">{subject} </span>}
      {refused && (
        <span className="font-medium text-[0.8125rem] text-destructive">Not applied </span>
      )}
      {from !== undefined && (
        <>
          <Value past>{from}</Value>
          <ArrowRight aria-hidden className="mx-1 inline size-3 -translate-y-px opacity-60" />
          <span className="sr-only"> to </span>
        </>
      )}
      {to !== undefined && (
        <Value struck={refused !== undefined} tone={refused ? undefined : line.tone}>
          {to}
        </Value>
      )}
      {items?.map((item, index) => (
        // Tags of one name can share a write, and their order never changes.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <span key={index}>
          {index > 0 && ' '}
          <Value struck={!item.added}>
            <span aria-hidden className="mr-0.5 inline-block no-underline opacity-60">
              {item.added ? '+' : '−'}
            </span>
            <span className="sr-only">{item.added ? 'added ' : 'removed '}</span>
            {item.name}
          </Value>
        </span>
      ))}
      {note && <span className="text-muted-foreground/85">{note}</span>}
      {refused && (
        <span className="block pt-0.5 text-[0.8125rem] leading-5">
          {refused.kept === undefined ? '' : `Kept ${refused.kept} · `}
          {refused.reason}
        </span>
      )}
    </Tag>
  );
}

/**
 * Rows render only when their own data changes: switching tabs must stay cheap, or the render
 * holds up the tab indicator's spring on a phone.
 */
export const HistoryRow = memo(function HistoryRow({
  entry,
  context,
  onRecoverDescription,
}: {
  entry: ActivityEntry;
  context: HistoryContext;
  onRecoverDescription: (entry: ActivityEntry) => void;
}) {
  const lines = entryLines(entry, context);
  const agent = useAgent(entry.workspaceId, entry.viaAgentId);
  const source = entrySource(entry, agent?.name);
  const [named, setNamed] = useState(false);
  const reducedMotion = useReducedMotion();
  const nameId = useId();
  const via = source && `Via ${source.name}`;
  // GitHub's mark says who; everyone else who is not the reader is named.
  const who =
    entry.userId !== signedInUserId && source?.kind !== 'github' ? author(entry.userId) : null;
  return (
    <div className="flex gap-3 px-2 text-muted-foreground text-sm leading-6">
      <span className="flex shrink-0 flex-col items-center">
        <span className="py-0.5">
          <HistoryNode line={leadLine(lines)} context={context} />
        </span>
        <span aria-hidden data-history-rail="" className="w-px flex-1 bg-foreground/15" />
      </span>
      <div className="min-w-0 flex-1 pt-0.5 pb-3">
        {lines.map((line, index) => (
          // Lines are the entry's own changes, in the order it holds them, which never changes.
          // biome-ignore lint/suspicious/noArrayIndexKey: see above
          <HistoryLineText key={index} line={line} />
        ))}
        {who && <p className="text-xs leading-5">{who}</p>}
        <AnimatePresence initial={false}>
          {named && via && (
            <motion.div
              id={nameId}
              initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
              transition={reducedMotion ? curves.fade : springs.pane}
              className="overflow-clip text-xs leading-5"
            >
              {via}
            </motion.div>
          )}
        </AnimatePresence>
        {entry.changes.some(
          (change) =>
            change.field === 'description' &&
            !change.applied &&
            descriptionSchema.safeParse(change.rejectedDocument).success,
        ) && (
          <Button
            variant="link"
            className="h-auto px-0 py-1.5"
            onClick={() => onRecoverDescription(entry)}
          >
            Recover description
          </Button>
        )}
      </div>
      <span className="flex h-7 shrink-0 items-center gap-1 text-muted-foreground/80 text-xs tabular-nums">
        {via && (
          // A touch screen has no hints, so a tap spells the name out under the change.
          <Hint label={via}>
            <button
              type="button"
              aria-label={via}
              aria-expanded={named}
              aria-controls={named ? nameId : undefined}
              data-history-source={source.kind}
              onClick={() => {
                haptics.toggle();
                setNamed(!named);
              }}
              className="relative flex size-6 items-center justify-center rounded-full outline-none transition-colors after:absolute after:-inset-2 hover:bg-foreground/[0.07] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 pointer-fine:after:hidden [&_svg]:size-3.5"
            >
              {source.kind === 'github' ? (
                <GithubMark />
              ) : agent?.color || agent?.icon ? (
                // The agent's own mark, in its color (THR-201).
                <AgentAvatar agent={agent} className="size-5 [&_svg]:size-3" />
              ) : (
                <Bot aria-hidden />
              )}
            </button>
          </Hint>
        )}
        <Hint label={`${fullTime(entry.createdAt)}, when it synced`} describe>
          <time dateTime={entry.createdAt} className="whitespace-nowrap">
            {clockTime(entry.createdAt)}
          </time>
        </Hint>
      </span>
    </div>
  );
});

/** An entry's place on the rail. One that syncs in while the list is shown opens its room. */
function HistoryItem({
  id,
  arrive,
  children,
}: {
  id: string;
  arrive: boolean;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion();
  // Decided once: the entries already here take plain items, so a long history stays light.
  const [arrived] = useState(arrive);
  const [moving, setMoving] = useState(arrive);
  const place = {
    id: `history-${id}`,
    tabIndex: -1,
    className:
      'scroll-m-6 rounded-2xl outline-none [overflow-wrap:anywhere] focus:ring-2 focus:ring-ring/60',
  };
  if (!arrived) return <li {...place}>{children}</li>;
  return (
    // The task pane's own presence holds back initial states, so an arrival stands outside it.
    <PresenceContext.Provider value={null}>
      <motion.li
        {...place}
        initial={reducedMotion ? { opacity: 0 } : { height: 0, opacity: 0 }}
        animate={{ height: 'auto', opacity: 1 }}
        transition={
          reducedMotion
            ? curves.fade
            : { height: springs.pane, default: { ...curves.enter, delay: 0.06 } }
        }
        onAnimationComplete={() => setMoving(false)}
        style={{ overflow: moving ? 'clip' : undefined }}
      >
        {children}
      </motion.li>
    </PresenceContext.Provider>
  );
}

/**
 * The task's history as a timeline: newest first, so the latest change is in view as the tab
 * opens, along a rail that runs from day to day.
 */
export const TaskHistory = memo(
  function TaskHistory({
    entries,
    loading,
    today,
    context,
    onRecoverDescription,
  }: {
    /** Oldest first, as the timeline has them. */
    entries: readonly ActivityEntry[];
    loading: boolean;
    /** The day it is, so that a new one renames the days. */
    today: string;
    context: HistoryContext;
    onRecoverDescription: (entry: ActivityEntry) => void;
  }) {
    const [settled, setSettled] = useState(false);
    useEffect(() => {
      if (!loading) setSettled(true);
    }, [loading]);
    return historyDays(entries).map((day, index) => (
      // The rail ends at the oldest entry's mark.
      <div key={day.key} className="last:[&_li:last-child_[data-history-rail]]:hidden">
        <div className="flex gap-3 px-2">
          <span aria-hidden className="flex w-6 shrink-0 justify-center">
            {index > 0 && <span className="w-px bg-foreground/15" />}
          </span>
          <h3
            className={cn(
              'pb-1 font-medium text-muted-foreground/80 text-xs leading-5',
              index > 0 && 'pt-1',
            )}
          >
            {dayLabel(day.at, new Date(today))}
          </h3>
        </div>
        <ol>
          {day.entries.map((entry) => (
            <HistoryItem key={entry.id} id={entry.id} arrive={settled}>
              <HistoryRow
                entry={entry}
                context={context}
                onRecoverDescription={onRecoverDescription}
              />
            </HistoryItem>
          ))}
        </ol>
      </div>
    ));
  },
  (before, after) =>
    before.loading === after.loading &&
    before.today === after.today &&
    before.context === after.context &&
    before.onRecoverDescription === after.onRecoverDescription &&
    before.entries.length === after.entries.length &&
    before.entries.every((entry, index) => entry === after.entries[index]),
);

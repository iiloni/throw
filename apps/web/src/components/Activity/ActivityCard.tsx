import { AtSign, MessageSquare, Reply } from 'lucide-react';
import { Fragment, type ReactNode } from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { MAX_TILE_LINES } from '@/components/AppShell/QuietModeQueue';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import type { HistoryContext } from '@/components/TaskDetails/history';
import {
  HistoryLineText,
  HistoryNode,
  PlainHistoryNode,
} from '@/components/TaskDetails/TaskHistory';
import {
  type ActivityActor,
  type ActivityItem,
  type ActivityProject,
  actorKey,
} from '@/lib/activityFeed';
import { useAgent } from '@/lib/mentionables';
import { cn } from '@/lib/utils';

/**
 * Activity's cards (THR-289): a task's changes (Unread's all of them, All's one hand's burst),
 * headed by its key and title, with each change on a
 * line of its own in the History tab's words and each comment quoted, as the quiet mode queue
 * tells what waits. Who made them and when is signed once, at the card's foot (THR-292).
 */

/** Changes a card tells before the rest are only counted. */
export const CARD_ITEMS = 4;
/** The sidebar's narrower cards tell fewer. */
export const COMPACT_CARD_ITEMS = 3;

/** The card's surface. Its fill is `--row-fill`, so actions can fade in over it on its colour. */
export function cardClass(open: boolean) {
  return cn(
    'group/row relative rounded-2xl border border-border bg-[var(--row-fill)] shadow-[0_1px_2px_oklch(0_0_0/0.06)] transition-colors [--row-fill:var(--activity-card)] hover:[--row-fill:var(--activity-card-hover)]',
    open && 'ring-2 ring-brand ring-inset',
  );
}

/** The card a task screen grows out of and lands back in: the whole card, edge and all. */
export function originOf(button: HTMLElement): HTMLElement {
  return button.closest<HTMLElement>('[data-task-origin]') ?? button;
}

/** The button a whole card is, opening its task. */
export function cardButtonClass(compact: boolean) {
  return cn(
    'flex w-full min-w-0 flex-col rounded-2xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
    compact ? 'gap-2 p-3' : 'gap-2.5 p-3.5 sm:p-4',
  );
}

/**
 * The card's head, one line: its project's mark (dotted while unread), its key and title, cut
 * short rather than wrapped, a mention or reply addressed to the reader, and `trailing` (when)
 * at its end. The project shows in the mark's tint and the key.
 */
export function CardHead({
  project,
  taskKey,
  title,
  unread = false,
  addressed = null,
  trailing,
  className,
  compact,
}: {
  project: Pick<ActivityProject, 'color' | 'icon'> | undefined;
  taskKey: string;
  title: string;
  unread?: boolean;
  addressed?: 'mention' | 'reply' | null;
  trailing?: ReactNode;
  /** Room kept at its end for the card's actions. */
  className?: string;
  compact: boolean;
}) {
  return (
    <span className={cn('flex min-w-0 items-center gap-2', compact ? 'h-5' : 'h-6', className)}>
      <span
        data-color={project?.color}
        className={cn(
          'relative flex shrink-0 items-center justify-center bg-tint text-tint-accent has-[>[data-project-icon=custom]]:bg-transparent',
          compact ? 'size-5 rounded-md' : 'size-6 rounded-lg',
        )}
      >
        <ProjectIcon
          name={project?.icon ?? null}
          className={compact ? 'size-3' : 'size-3.5'}
          customClassName={compact ? 'size-5' : 'size-6'}
        />
        {unread && (
          <span
            aria-hidden
            data-unread-dot=""
            className="absolute -top-1 -right-1 size-2.5 rounded-full bg-brand ring-2 ring-[var(--row-fill)]"
          />
        )}
      </span>
      <span
        data-color={project?.color}
        className="shrink-0 font-semibold text-tint-accent text-xs tabular-nums"
      >
        {taskKey}
      </span>
      <span
        data-card-title=""
        className={cn(
          'min-w-0 flex-1 truncate',
          compact ? 'text-[0.8125rem]' : 'text-sm',
          unread ? 'font-semibold' : 'font-medium',
        )}
      >
        {title}
      </span>
      {addressed && (
        <span
          data-color="mint"
          className={cn(
            'flex shrink-0 items-center gap-1 rounded-md bg-tint font-medium text-[0.6875rem] text-tint-accent leading-5',
            compact ? 'size-5 justify-center' : 'px-1.5',
          )}
        >
          {addressed === 'mention' ? (
            <AtSign aria-hidden className="size-3" />
          ) : (
            <Reply aria-hidden className="size-3" />
          )}
          <span className={compact ? 'sr-only' : undefined}>
            {addressed === 'mention' ? 'Mention' : 'Reply'}
          </span>
        </span>
      )}
      {trailing && <span className="flex shrink-0 items-center pl-1">{trailing}</span>}
    </span>
  );
}

export const workspaceOf = (item: ActivityItem) =>
  item.type === 'entry' ? item.entry.workspaceId : item.comment.workspaceId;

/** Each hand in rows, once, in the order they first appear (newest first). */
export function actorsOf(items: readonly ActivityItem[]) {
  const seen = new Map<string, ActivityActor>();
  for (const item of items) {
    const key = actorKey(item.actor);
    if (!seen.has(key)) seen.set(key, item.actor);
  }
  return [...seen.values()];
}

/**
 * A card's changes, newest first, with nothing between them (THR-292): at most `limit` of them,
 * how many more there are of `total` (the rows the card stands for, shown or not), and `foot`,
 * its one byline, under them all.
 */
export function CardItems({
  id,
  items,
  total = items.length,
  limit,
  context,
  foot,
}: {
  id?: string;
  items: readonly ActivityItem[];
  total?: number;
  limit: number;
  context: HistoryContext;
  foot: ReactNode;
}) {
  const shown = items.slice(0, limit);
  const more = total - shown.length;
  // A card of several hands names each at the first of its lines in a run, in the line itself:
  // the foot's byline cannot say which line is whose.
  const several = actorsOf(items).length > 1;
  return (
    <span id={id} className="flex min-w-0 flex-col">
      {shown.map((item, index) => (
        <Fragment key={item.id}>
          <CardItem
            item={item}
            context={context}
            actor={
              several && (index === 0 || actorKey(shown[index - 1]!.actor) !== actorKey(item.actor))
                ? item.actor
                : null
            }
          />{' '}
        </Fragment>
      ))}
      {more > 0 && (
        <span className="pt-1 pl-[2.125rem] text-muted-foreground text-xs leading-5">
          and {more} more
        </span>
      )}{' '}
      {foot}
    </span>
  );
}

/** How a byline names its hands: one, two, or the first two and how many others. */
export function actorNames(actors: readonly Pick<ActivityActor, 'name'>[]) {
  const [first, second, ...rest] = actors.map((actor) => actor.name);
  if (!second) return first ?? '';
  if (rest.length === 0) return `${first} and ${second}`;
  return `${first}, ${second} and ${rest.length} ${rest.length === 1 ? 'other' : 'others'}`;
}

/**
 * Who made a card's changes, and when: signed once at its foot, in line with their text. An
 * agent leading it wears its avatar.
 */
export function Byline({
  actors,
  workspaceId,
  when,
  className,
}: {
  actors: readonly Pick<ActivityActor, 'type' | 'agentId' | 'name'>[];
  workspaceId: string;
  when?: string;
  className?: string;
}) {
  const lead = actors[0];
  const agent = useAgent(workspaceId, lead?.type === 'agent' ? lead.agentId : null);
  return (
    <span
      data-card-byline=""
      className={cn(
        'flex min-w-0 items-center gap-1.5 pt-2 pl-[2.125rem] text-muted-foreground text-xs leading-5',
        className,
      )}
    >
      {lead?.type === 'agent' && (
        <AgentAvatar agent={agent} className="size-4 shrink-0 [&_svg]:size-2.5" />
      )}
      {/* Spaced, so a description read from the card keeps its words apart. */}
      <span className="min-w-0 truncate font-medium text-foreground/75">{actorNames(actors)}</span>
      {when && (
        <>
          {' '}
          <span aria-hidden className="shrink-0">
            ·
          </span>{' '}
          <span className="shrink-0 tabular-nums">{when}</span>
        </>
      )}
    </span>
  );
}

/** Who made a line, named at its start, where a card holds several hands' lines. */
function LineActor({ actor }: { actor: ActivityActor }) {
  return (
    <>
      <span data-line-actor="" className="font-medium text-foreground/80">
        {actor.name}
      </span>
      <span aria-hidden> · </span>
    </>
  );
}

/** One write, a line per field, or one comment, quoted. */
function CardItem({
  item,
  context,
  actor,
}: {
  item: ActivityItem;
  context: HistoryContext;
  /** Named at the start of the line, where the card holds several hands' lines. */
  actor: ActivityActor | null;
}) {
  const lines = item.type === 'entry' ? item.lines.slice(0, MAX_TILE_LINES) : [];
  const moreLines = item.type === 'entry' ? item.lines.length - lines.length : 0;
  return (
    <span
      data-activity-item={item.id}
      data-activity-kind={item.kind}
      data-actor={item.actor.class}
      className="flex min-w-0 gap-2.5 pt-1.5"
    >
      {item.type === 'comment' ? (
        <PlainHistoryNode icon={item.replyToId ? Reply : MessageSquare} />
      ) : (
        <HistoryNode line={item.lead} context={context} />
      )}
      <span className="min-w-0 flex-1 text-[0.8125rem] text-muted-foreground leading-6">
        {item.type === 'comment' ? (
          <span
            data-activity-quote=""
            className="line-clamp-3 border-foreground/15 border-l-2 pl-2.5 text-foreground/85 [overflow-wrap:anywhere]"
          >
            {actor && <LineActor actor={actor} />}
            {item.excerpt}
          </span>
        ) : (
          <>
            {lines.map((line, index) => (
              // A write's lines keep their order.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <Fragment key={index}>
                <span className="block [overflow-wrap:anywhere]">
                  {index === 0 && actor && <LineActor actor={actor} />}
                  <HistoryLineText as="span" line={line} />
                </span>{' '}
              </Fragment>
            ))}
            {moreLines > 0 && (
              <span className="block text-xs leading-5">
                and {moreLines} more {moreLines === 1 ? 'change' : 'changes'}
              </span>
            )}
          </>
        )}
      </span>
    </span>
  );
}

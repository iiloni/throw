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
import type { ActivityActor, ActivityItem, ActivityProject } from '@/lib/activityFeed';
import { useAgent } from '@/lib/mentionables';
import { cn } from '@/lib/utils';

/**
 * Activity's cards (THR-289): one per task, headed by its key and title, with each change on a
 * line of its own in the History tab's words and each comment quoted, as the quiet mode queue
 * tells what waits. Who made them and when is signed under them, once for a run of them.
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

/** The button a whole card is, opening its task. */
export function cardButtonClass(compact: boolean) {
  return cn(
    'flex w-full min-w-0 flex-col rounded-2xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring',
    compact ? 'gap-2 p-3' : 'gap-2.5 p-3.5 sm:p-4',
  );
}

/**
 * The card's head: its project's mark (dotted while unread), its key and project, a mention or
 * reply addressed to the reader, and `trailing` (when) at its end; its title, whole, below.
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
  project: Pick<ActivityProject, 'name' | 'color' | 'icon'> | undefined;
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
    <>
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
        {project && (
          <span className="min-w-0 truncate text-muted-foreground text-xs">{project.name}</span>
        )}
        {addressed && (
          <span
            data-color="mint"
            className="flex shrink-0 items-center gap-1 rounded-md bg-tint px-1.5 font-medium text-[0.6875rem] text-tint-accent leading-5"
          >
            {addressed === 'mention' ? (
              <AtSign aria-hidden className="size-3" />
            ) : (
              <Reply aria-hidden className="size-3" />
            )}
            {addressed === 'mention' ? 'Mention' : 'Reply'}
          </span>
        )}
        {trailing && <span className="ml-auto flex shrink-0 items-center pl-1">{trailing}</span>}
      </span>
      <span
        className={cn(
          'line-clamp-2 [overflow-wrap:anywhere]',
          compact ? 'text-[0.875rem] leading-5' : 'text-[0.9375rem] leading-[1.375rem]',
          unread ? 'font-semibold' : 'font-medium',
        )}
      >
        {title}
      </span>
    </>
  );
}

/** Rows one after another by the same hand at the same time, told under one byline. */
type Run = { actor: ActivityActor; workspaceId: string; when: string; items: ActivityItem[] };

const actorKey = (actor: ActivityActor) =>
  `${actor.type}:${actor.agentId ?? actor.userId ?? ''}:${actor.name}`;

function runsOf(items: readonly ActivityItem[], timeOf: (at: string) => string) {
  const runs: Run[] = [];
  for (const item of items) {
    const when = item.at ? timeOf(item.at) : 'Sending';
    const run = runs.at(-1);
    if (run && run.when === when && actorKey(run.actor) === actorKey(item.actor))
      run.items.push(item);
    else runs.push({ actor: item.actor, workspaceId: workspaceOf(item), when, items: [item] });
  }
  return runs;
}

export const workspaceOf = (item: ActivityItem) =>
  item.type === 'entry' ? item.entry.workspaceId : item.comment.workspaceId;

/**
 * A card's changes, newest first: at most `limit` of them, and how many more there are of
 * `total` (the rows the card stands for, shown or not).
 */
export function CardItems({
  id,
  items,
  total = items.length,
  limit,
  context,
  timeOf,
}: {
  id?: string;
  items: readonly ActivityItem[];
  total?: number;
  limit: number;
  context: HistoryContext;
  timeOf: (at: string) => string;
}) {
  const shown = items.slice(0, limit);
  const more = total - shown.length;
  return (
    <span id={id} className="flex min-w-0 flex-col gap-2">
      {runsOf(shown, timeOf).map((run) => (
        <span key={run.items[0]!.id} className="flex min-w-0 flex-col">
          {run.items.map((item) => (
            <Fragment key={item.id}>
              <CardItem item={item} context={context} />{' '}
            </Fragment>
          ))}
          <Byline
            actor={run.actor}
            workspaceId={run.workspaceId}
            when={run.when}
            className="pt-1 pl-[2.125rem]"
          />
        </span>
      ))}
      {more > 0 && (
        <span className="pl-[2.125rem] text-muted-foreground text-xs leading-5">
          and {more} more
        </span>
      )}
    </span>
  );
}

/** Who made a run of changes, and when: signed under them, in line with their text. */
export function Byline({
  actor,
  workspaceId,
  when,
  className,
}: {
  actor: Pick<ActivityActor, 'type' | 'agentId' | 'name'>;
  workspaceId: string;
  when: string;
  className?: string;
}) {
  const agent = useAgent(workspaceId, actor.type === 'agent' ? actor.agentId : null);
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs leading-5',
        className,
      )}
    >
      {actor.type === 'agent' && (
        <AgentAvatar agent={agent} className="size-4 shrink-0 [&_svg]:size-2.5" />
      )}
      {/* Spaced, so a description read from the card keeps its words apart. */}
      <span className="min-w-0 truncate font-medium text-foreground/75">{actor.name}</span>{' '}
      <span aria-hidden className="shrink-0">
        ·
      </span>{' '}
      <span className="shrink-0 tabular-nums">{when}</span>
    </span>
  );
}

/** One write, a line per field, or one comment, quoted. */
function CardItem({ item, context }: { item: ActivityItem; context: HistoryContext }) {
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
            {item.excerpt}
          </span>
        ) : (
          <>
            {lines.map((line, index) => (
              // A write's lines keep their order.
              // biome-ignore lint/suspicious/noArrayIndexKey: see above
              <Fragment key={index}>
                <span className="block [overflow-wrap:anywhere]">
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

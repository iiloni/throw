import type { Status } from '@throw/shared';
import { History, MessageSquare } from 'lucide-react';
import { useEffect, useMemo, useRef } from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import { clockTime, type HistoryContext } from '@/components/TaskDetails/history';
import { HistoryLineText, HistoryNode } from '@/components/TaskDetails/TaskHistory';
import { Button } from '@/components/ui/button';
import { type ActivityItem, type ActivityPage, activityDays } from '@/lib/activityFeed';
import { useAgent } from '@/lib/mentionables';
import { cn } from '@/lib/utils';
import { useNow } from './useNow';

/**
 * The All tab: the workspace's log and comments as they happened, newest first and under the
 * day they happened on. There is nothing to read or clear here; it is the record.
 */
export function ActivityFeed({
  page,
  statuses,
  filtered,
  loading,
  openTaskId,
  onLoadMore,
  onClearFilters,
  onOpen,
}: {
  page: ActivityPage;
  statuses: readonly Status[];
  filtered: boolean;
  loading: boolean;
  openTaskId: string | null;
  onLoadMore: () => void;
  onClearFilters: () => void;
  onOpen: (item: ActivityItem, from: HTMLElement) => void;
}) {
  const now = useNow();
  const days = useMemo(() => activityDays(page.items, now), [page.items, now]);
  const context = useMemo<HistoryContext>(() => {
    const byId = new Map(statuses.map((status) => [status.id, status]));
    return { priorityNames: [], parentName: () => undefined, status: (id) => byId.get(id) };
  }, [statuses]);
  const sentinel = useRef<HTMLDivElement>(null);
  const { hasMore } = page;
  // The next page loads as the end comes near, and the button is there for whoever gets first.
  useEffect(() => {
    const element = sentinel.current;
    if (!element || !hasMore || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore();
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, onLoadMore]);
  if (page.items.length === 0)
    return loading ? (
      <p role="status" className="px-6 py-10 text-center text-muted-foreground text-sm">
        Loading activity…
      </p>
    ) : filtered ? (
      <EmptyState icon={History} title="Nothing matches">
        <p>No activity here matches these filters.</p>
        <Button variant="ghost" className="mt-3" onClick={onClearFilters}>
          Clear filters
        </Button>
      </EmptyState>
    ) : (
      <EmptyState icon={History} title="No activity yet">
        Changes and comments across this workspace’s projects show up here.
      </EmptyState>
    );
  return (
    <div className="flex flex-col">
      {days.map((day) => (
        <section key={day.key} aria-label={day.label} data-activity-day={day.key}>
          <h2 className="sticky top-0 z-10 px-3 py-2 font-semibold text-muted-foreground text-xs uppercase tracking-[0.06em]">
            <span
              aria-hidden
              className="page-top-blur day-heading-blur absolute -inset-x-3 top-0 -bottom-5 -z-10"
            />
            {day.label}
          </h2>
          <ul className="flex flex-col gap-0.5 pb-3">
            {day.items.map((item) => (
              <li key={item.id}>
                <FeedRow
                  item={item}
                  context={context}
                  open={item.task.id === openTaskId}
                  onOpen={(from) => onOpen(item, from)}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
      <div ref={sentinel} className="flex justify-center py-4">
        {hasMore && (
          <Button variant="ghost" onClick={onLoadMore}>
            Show more
          </Button>
        )}
      </div>
    </div>
  );
}

function FeedRow({
  item,
  context,
  open,
  onOpen,
}: {
  item: ActivityItem;
  context: HistoryContext;
  open: boolean;
  onOpen: (from: HTMLElement) => void;
}) {
  const agent = useAgent(workspaceOf(item), item.actor.agentId);
  const key = item.task.key ?? 'Pending';
  const extra = item.type === 'entry' ? item.lines.length - 1 : 0;
  return (
    <button
      type="button"
      data-activity-item={item.id}
      data-activity-kind={item.kind}
      data-actor={item.actor.class}
      aria-current={open ? 'true' : undefined}
      onClick={(event) => onOpen(event.currentTarget)}
      className={cn(
        'flex w-full items-start gap-3 rounded-2xl px-3 py-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
        open ? 'bg-accent' : 'hover:bg-accent/50',
      )}
    >
      <span className="mt-0.5 flex shrink-0">
        {item.type === 'comment' ? (
          <span
            aria-hidden
            className="flex size-6 items-center justify-center rounded-full bg-foreground/[0.07] text-muted-foreground [&_svg]:size-3.5"
          >
            <MessageSquare />
          </span>
        ) : (
          <HistoryNode line={item.lead} context={context} />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-2 text-sm">
          <span
            data-color={item.project.color}
            className="flex shrink-0 items-center gap-1 self-center text-tint-accent"
          >
            <ProjectIcon name={item.project.icon} className="size-3.5" customClassName="size-4" />
          </span>
          <span className="shrink-0 font-medium text-muted-foreground text-xs tabular-nums">
            {key}
          </span>
          <span className="min-w-0 flex-1 truncate font-medium">
            {item.task.title || 'Untitled task'}
          </span>
          <time
            dateTime={item.at ?? undefined}
            className="shrink-0 text-muted-foreground text-xs tabular-nums"
          >
            {item.at ? clockTime(item.at) : 'Sending'}
          </time>
        </span>
        <span className="min-w-0 text-muted-foreground text-sm leading-6">
          {item.type === 'comment' ? (
            <span className="line-clamp-2 text-foreground/85">{item.excerpt}</span>
          ) : item.lead ? (
            <span className="line-clamp-2">
              <HistoryLineText as="span" line={item.lead} />
              {extra > 0 && <span className="text-xs"> +{extra} more</span>}
            </span>
          ) : null}
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs">
          {item.actor.type === 'agent' && (
            <AgentAvatar agent={agent} className="size-4 [&_svg]:size-2.5" />
          )}
          <span className="truncate">{item.actor.name}</span>
          <span aria-hidden>·</span>
          <span className="truncate">{item.project.name}</span>
        </span>
      </span>
    </button>
  );
}

const workspaceOf = (item: ActivityItem) =>
  item.type === 'entry' ? item.entry.workspaceId : item.comment.workspaceId;

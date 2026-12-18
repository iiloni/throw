import type { Status } from '@throw/shared';
import { History } from 'lucide-react';
import { type RefObject, useEffect, useId, useMemo, useRef } from 'react';
import { EmptyState } from '@/components/EmptyState/EmptyState';
import { clockTime, type HistoryContext } from '@/components/TaskDetails/history';
import { Button } from '@/components/ui/button';
import {
  type ActivityGroup,
  type ActivityGrouping,
  type ActivityItem,
  type ActivityPage,
  activityDays,
} from '@/lib/activityFeed';
import { cn } from '@/lib/utils';
import {
  actorsOf,
  Byline,
  CARD_ITEMS,
  CardHead,
  CardItems,
  COMPACT_CARD_ITEMS,
  cardButtonClass,
  cardClass,
  originOf,
  workspaceOf,
} from './ActivityCard';
import { useNow } from './useNow';

/**
 * Marks each day heading `data-stuck` while it is held at the top of its scroller, which cuts
 * the pixel it sits above the top by.
 */
function useStuckHeadings(list: RefObject<HTMLElement | null>, days: unknown) {
  useEffect(() => {
    const element = list.current;
    if (!element || !days || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const stuck =
            entry.intersectionRatio > 0 &&
            entry.intersectionRatio < 1 &&
            entry.intersectionRect.top > entry.boundingClientRect.top;
          entry.target.toggleAttribute('data-stuck', stuck);
        }
      },
      { threshold: [0, 1] },
    );
    for (const heading of element.querySelectorAll('[data-day-heading]')) observer.observe(heading);
    return () => observer.disconnect();
  }, [list, days]);
}

/**
 * The All tab: the workspace's log and comments as they happened, newest first and under the
 * day they happened on (THR-289). One hand's burst of changes to a task is one card, signed at
 * its foot (`foldActivity`, THR-292), or by the device's choice each task's changes of the day
 * are (`groupByTask`). There is nothing to read or clear here; it is the record.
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
  grouping = 'time',
  compact = false,
}: {
  page: ActivityPage;
  statuses: readonly Status[];
  filtered: boolean;
  loading: boolean;
  openTaskId: string | null;
  onLoadMore: () => void;
  onClearFilters: () => void;
  onOpen: (item: ActivityItem, from: HTMLElement) => void;
  grouping?: ActivityGrouping;
  /** The sidebar's calmer rows, under plainer day headings. */
  compact?: boolean;
}) {
  const now = useNow();
  const days = useMemo(() => activityDays(page.items, now, grouping), [page.items, now, grouping]);
  const context = useMemo<HistoryContext>(() => {
    const byId = new Map(statuses.map((status) => [status.id, status]));
    return { priorityNames: [], parentName: () => undefined, status: (id) => byId.get(id) };
  }, [statuses]);
  const sentinel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useStuckHeadings(list, days);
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
      <EmptyState icon={History} title="Nothing matches" compact={compact}>
        <p>No activity here matches these filters.</p>
        <Button variant="ghost" className="mt-3" onClick={onClearFilters}>
          Clear filters
        </Button>
      </EmptyState>
    ) : (
      <EmptyState icon={History} title="No activity yet" compact={compact}>
        Changes and comments across this workspace’s projects show up here.
      </EmptyState>
    );
  return (
    <div ref={list} className="flex flex-col">
      {days.map((day) => (
        <section key={day.key} aria-label={day.label} data-activity-day={day.key}>
          <h2
            data-day-heading=""
            className={cn(
              // A pixel above the top, so a stuck heading is cut by it (`useStuckHeadings`).
              'group/day sticky top-[-1px] z-10 font-semibold text-muted-foreground uppercase tracking-[0.06em]',
              compact ? 'px-3 py-2 text-[0.6875rem]' : 'px-4 py-2.5 text-xs',
            )}
          >
            {/* Its glass reaches past it for rows passing under, so it shows only while stuck:
                at rest it would veil the day's first row. */}
            <span
              aria-hidden
              className="page-top-blur day-heading-blur invisible absolute -inset-x-3 top-0 -bottom-5 -z-10 group-data-[stuck]/day:visible"
            />
            {day.label}
          </h2>
          <ul className={cn('flex flex-col', compact ? 'gap-2 pb-3' : 'gap-2.5 pb-4')}>
            {day.groups.map((group) => (
              <li key={group.id}>
                <FeedCard
                  group={group}
                  context={context}
                  open={group.task.id === openTaskId}
                  onOpen={onOpen}
                  compact={compact}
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

/** A card of a task's changes, opening the task. */
function FeedCard({
  group,
  context,
  open,
  onOpen,
  compact,
}: {
  group: ActivityGroup;
  context: HistoryContext;
  open: boolean;
  onOpen: (item: ActivityItem, from: HTMLElement) => void;
  compact: boolean;
}) {
  const described = useId();
  const key = group.task.key ?? 'Pending';
  const title = group.task.title || 'Untitled task';
  return (
    <div
      data-activity-card={group.task.id}
      data-task-origin={group.task.id}
      data-task-blend=""
      data-compact={compact ? '' : undefined}
      className={cardClass(open)}
    >
      <button
        type="button"
        aria-current={open ? 'true' : undefined}
        aria-label={`${key} ${title}`}
        aria-describedby={described}
        onClick={(event) => onOpen(group.items[0]!, originOf(event.currentTarget))}
        className={cardButtonClass(compact)}
      >
        <CardHead project={group.project} taskKey={key} title={title} compact={compact} />
        <CardItems
          id={described}
          items={group.items}
          limit={compact ? COMPACT_CARD_ITEMS : CARD_ITEMS}
          context={context}
          foot={
            <Byline
              actors={actorsOf(group.items)}
              workspaceId={workspaceOf(group.items[0]!)}
              when={whenOf(group.items)}
            />
          }
        />
      </button>
    </div>
  );
}

/** When a card's burst of changes ended, as the feed is ordered by. */
function whenOf(items: readonly ActivityItem[]) {
  const newest = items[0]?.at;
  return newest ? clockTime(newest) : 'Sending';
}

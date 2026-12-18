import type { Project } from '@throw/shared';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FilterX,
  Layers,
  ListTree,
  SlidersHorizontal,
} from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import { type ReactNode, useId } from 'react';
import { z } from 'zod';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import type { ActivityFilter, ActivityGrouping } from '@/lib/activityFeed';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { usePersistentState } from '@/lib/storage';
import { cn } from '@/lib/utils';
import { unreadLabel } from './summary';
import { menuItem } from './UnreadList';

export type ActivityTab = 'unread' | 'all';

/** The list the tabs show, which they name as theirs. */
export const ACTIVITY_PANEL = 'activity-panel';

export const ACTORS: readonly { value: ActivityFilter['actor']; label: string }[] = [
  { value: 'all', label: 'Anyone' },
  { value: 'agents', label: 'Agents' },
  { value: 'you', label: 'You' },
  { value: 'github', label: 'GitHub' },
  { value: 'others', label: 'Others' },
];

/** How cards gather rows (THR-292): as it happened by default, or by task. */
export const GROUPINGS: readonly Option<ActivityGrouping>[] = [
  { value: 'time', label: 'As it happened', icon: <Clock className="size-4" aria-hidden /> },
  { value: 'task', label: 'By task', icon: <ListTree className="size-4" aria-hidden /> },
];

/**
 * How Activity gathers its cards, remembered on the device and shared by the page and the
 * sidebar, so the sidebar opening the full page keeps it.
 */
export function useActivityGrouping() {
  return usePersistentState('throw-activity-grouping', z.enum(['time', 'task']), 'time');
}

export const KINDS: readonly { value: ActivityFilter['kind']; label: string }[] = [
  { value: 'all', label: 'All changes' },
  { value: 'comments', label: 'Comments' },
  { value: 'status', label: 'Status' },
  { value: 'other', label: 'Other' },
];

/** Unread and All, with the unread count beside its name; the chosen one on a sliding pill. */
export function ActivityTabs({
  tab,
  unread,
  onTab,
  panel = ACTIVITY_PANEL,
  compact = false,
  className,
}: {
  tab: ActivityTab;
  unread: number;
  onTab: (tab: ActivityTab) => void;
  /** The id of the list the tabs show. */
  panel?: string;
  /** The sidebar's smaller pair, beside its filters. */
  compact?: boolean;
  className?: string;
}) {
  const reduced = useReducedMotion();
  const pill = useId();
  const tabs: { value: ActivityTab; label: string; count?: number }[] = [
    { value: 'unread', label: 'Unread', count: unread },
    { value: 'all', label: 'All' },
  ];
  return (
    <div
      role="tablist"
      aria-label="Activity"
      className={cn(
        'flex rounded-lg bg-foreground/[0.06]',
        compact ? 'h-8 p-0.5' : 'h-10 p-1',
        className,
      )}
      onKeyDown={(event) => {
        // One tab stop, with the arrows choosing between them, as `SegmentedTabs` does.
        const from = Math.max(
          0,
          tabs.findIndex((item) => item.value === tab),
        );
        const next =
          event.key === 'Home'
            ? tabs[0]
            : event.key === 'End'
              ? tabs[tabs.length - 1]
              : event.key === 'ArrowRight'
                ? tabs[(from + 1) % tabs.length]
                : event.key === 'ArrowLeft'
                  ? tabs[(from - 1 + tabs.length) % tabs.length]
                  : null;
        if (!next) return;
        event.preventDefault();
        if (next.value !== tab) {
          haptics.selection();
          onTab(next.value);
        }
        event.currentTarget
          .querySelector<HTMLElement>(`[data-activity-tab="${next.value}"]`)
          ?.focus();
      }}
    >
      {tabs.map((item) => {
        const selected = item.value === tab;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panel}
            tabIndex={selected ? 0 : -1}
            aria-label={item.label}
            aria-description={item.count ? unreadLabel(item.count) : undefined}
            data-activity-tab={item.value}
            onClick={() => {
              if (selected) return;
              haptics.selection();
              onTab(item.value);
            }}
            className={cn(
              'relative flex flex-1 items-center justify-center gap-1.5 rounded-sm font-medium outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
              compact ? 'px-3 text-[0.8125rem]' : 'px-4 text-sm',
              selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {selected && (
              <motion.span
                aria-hidden
                layoutId={pill}
                transition={reduced ? { duration: 0 } : springs.snappy}
                className="segment-chosen absolute inset-0 rounded-sm"
              />
            )}
            <span className="relative">{item.label}</span>
            {item.count !== undefined && item.count > 0 && (
              <span
                aria-hidden
                data-unread-count=""
                className={cn(
                  'relative flex items-center justify-center rounded-full bg-brand font-semibold text-brand-foreground tabular-nums',
                  compact
                    ? 'h-4 min-w-4 px-1 text-[0.625rem]'
                    : 'h-5 min-w-5 px-1.5 text-[0.6875rem]',
                )}
              >
                {item.count > 99 ? '99+' : item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

type Option<T extends string> = { value: T; label: string; icon?: ReactNode; color?: string };

/** A desktop filter: a quiet chip naming what it keeps, opening a menu of the choices. */
export function FilterMenu<T extends string>({
  label,
  value,
  options,
  onChange,
  compact = false,
}: {
  label: string;
  value: T;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
  /** The sidebar's smaller chip. */
  compact?: boolean;
}) {
  const chosen = options.find((option) => option.value === value) ?? options[0]!;
  const narrowing = value !== options[0]?.value;
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={`${label}: ${chosen.label}`}
          data-activity-filter={label.toLowerCase()}
          className={cn(
            'flex items-center gap-1.5 rounded-lg outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
            compact ? 'h-8 max-w-40 px-2.5 text-[0.8125rem]' : 'h-10 max-w-56 px-3.5 text-sm',
            narrowing
              ? 'bg-accent font-medium text-brand-link hover:bg-accent/80'
              : 'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.1] hover:text-foreground',
          )}
        >
          {chosen.icon && (
            <span data-color={chosen.color} className="flex shrink-0 text-tint-accent">
              {chosen.icon}
            </span>
          )}
          <span className="truncate">{chosen.label}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 opacity-70" />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="start"
          sideOffset={6}
          collisionPadding={12}
          className="shell-menu glass-thick z-40 max-h-[min(70dvh,28rem)] min-w-52 overflow-y-auto rounded-2xl p-2"
        >
          <DropdownMenu.Label className="px-3 pt-1 pb-1 text-muted-foreground text-xs">
            {label}
          </DropdownMenu.Label>
          <DropdownMenu.RadioGroup value={value} onValueChange={(next) => onChange(next as T)}>
            {options.map((option) => (
              <DropdownMenu.RadioItem key={option.value} value={option.value} className={menuItem}>
                {option.icon && (
                  <span data-color={option.color} className="flex shrink-0 text-tint-accent">
                    {option.icon}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                <DropdownMenu.ItemIndicator>
                  <Check aria-hidden className="size-4" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** One of the sidebar's choices: a filter (`narrows` while not its first option) or a view. */
export type FilterChoice = {
  label: string;
  value: string;
  options: readonly Option<string>[];
  onChange: (value: string) => void;
  /** Counted on the button while it keeps less than everything; a view's never is. */
  filter?: boolean;
};

/**
 * The sidebar's filters and grouping in one menu, too narrow for a chip each: each choice is a
 * row naming what it keeps, opening its options beside it, and the button counts the filters
 * narrowing the list. While any does, the menu ends with Clear filters (`onClear`, which puts
 * them all back at once; the grouping stays).
 */
export function FiltersMenu({
  choices,
  onClear,
}: {
  choices: readonly FilterChoice[];
  onClear: () => void;
}) {
  const narrowing = choices.filter(
    (choice) => choice.filter !== false && choice.value !== choice.options[0]?.value,
  ).length;
  const filters = choices.filter((choice) => choice.filter !== false);
  const views = choices.filter((choice) => choice.filter === false);
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={narrowing ? `Filters, ${narrowing} on` : 'Filters'}
          data-activity-filters=""
          className={cn(
            'flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2.5 text-[0.8125rem] outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
            narrowing
              ? 'bg-accent font-medium text-brand-link hover:bg-accent/80'
              : 'bg-foreground/[0.06] text-muted-foreground hover:bg-foreground/[0.1] hover:text-foreground',
          )}
        >
          <SlidersHorizontal aria-hidden className="size-4" />
          <span>Filters</span>
          {narrowing > 0 && (
            <span
              aria-hidden
              className="flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 font-semibold text-[0.625rem] text-brand-foreground tabular-nums"
            >
              {narrowing}
            </span>
          )}
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={6}
          collisionPadding={12}
          className="shell-menu glass-thick z-40 min-w-60 rounded-2xl p-2"
        >
          {filters.map((choice) => (
            <ChoiceSub key={choice.label} choice={choice} />
          ))}
          {views.length > 0 && filters.length > 0 && (
            <DropdownMenu.Separator className="mx-2 my-1.5 h-px bg-border" />
          )}
          {views.map((choice) => (
            <ChoiceSub key={choice.label} choice={choice} />
          ))}
          {narrowing > 0 && (
            <>
              <DropdownMenu.Separator className="mx-2 my-1.5 h-px bg-border" />
              <DropdownMenu.Item
                data-activity-clear-filters=""
                onSelect={onClear}
                className={cn(menuItem, 'text-destructive')}
              >
                <FilterX aria-hidden className="size-4" />
                Clear filters
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** A choice's row in `FiltersMenu`, opening its options beside the menu. */
function ChoiceSub({ choice }: { choice: FilterChoice }) {
  const chosen =
    choice.options.find((option) => option.value === choice.value) ?? choice.options[0]!;
  return (
    <DropdownMenu.Sub>
      <DropdownMenu.SubTrigger
        data-activity-filter={choice.label.toLowerCase()}
        className={cn(menuItem, 'data-[state=open]:bg-accent')}
      >
        <span className="shrink-0 text-muted-foreground">{choice.label}</span>
        <span className="ml-auto flex min-w-0 items-center gap-1.5 font-medium">
          {chosen.icon && (
            <span data-color={chosen.color} className="flex shrink-0 text-tint-accent">
              {chosen.icon}
            </span>
          )}
          <span className="truncate">{chosen.label}</span>
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </DropdownMenu.SubTrigger>
      <DropdownMenu.Portal>
        <DropdownMenu.SubContent
          sideOffset={8}
          alignOffset={-8}
          collisionPadding={12}
          className="shell-menu glass-thick z-40 max-h-[min(70dvh,28rem)] min-w-52 overflow-y-auto rounded-2xl p-2"
        >
          <DropdownMenu.RadioGroup value={choice.value} onValueChange={choice.onChange}>
            {choice.options.map((option) => (
              <DropdownMenu.RadioItem key={option.value} value={option.value} className={menuItem}>
                {option.icon && (
                  <span data-color={option.color} className="flex shrink-0 text-tint-accent">
                    {option.icon}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{option.label}</span>
                <DropdownMenu.ItemIndicator>
                  <Check aria-hidden className="size-4" />
                </DropdownMenu.ItemIndicator>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.SubContent>
      </DropdownMenu.Portal>
    </DropdownMenu.Sub>
  );
}

/** The workspace's projects as filter choices, every project first. */
export function projectOptions(projects: readonly Project[]): Option<string>[] {
  return [
    { value: '', label: 'All projects', icon: <Layers className="size-4" aria-hidden /> },
    ...projects.map((project) => ({
      value: project.id,
      label: project.name,
      color: project.color,
      icon: <ProjectIcon name={project.icon} className="size-4" customClassName="size-4" />,
    })),
  ];
}

/** A phone's filter choices: a row of chips, one chosen, as large as a thumb needs. */
export function ChipGroup<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="pb-2 font-medium text-muted-foreground text-xs">{label}</legend>
      <div className="flex flex-wrap gap-2">
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <button
              key={option.value}
              type="button"
              aria-pressed={selected}
              onClick={() => {
                if (selected) return;
                haptics.selection();
                onChange(option.value);
              }}
              className={cn(
                'flex min-h-10 items-center gap-2 rounded-lg px-3.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
                selected
                  ? 'bg-foreground font-medium text-background'
                  : 'bg-foreground/[0.06] active:bg-foreground/[0.1]',
              )}
            >
              {option.icon && (
                <span
                  data-color={option.color}
                  className={cn('flex shrink-0', !selected && 'text-tint-accent')}
                >
                  {option.icon}
                </span>
              )}
              {option.label}
            </button>
          );
        })}
      </div>
    </fieldset>
  );
}

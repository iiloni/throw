import type { Project } from '@throw/shared';
import { Check, ChevronDown, Layers } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { DropdownMenu } from 'radix-ui';
import { type ReactNode, useId } from 'react';
import { ProjectIcon } from '@/components/ProjectIcon/ProjectIcon';
import type { ActivityFilter } from '@/lib/activityFeed';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { unreadLabel } from './summary';
import { menuItem } from './UnreadList';

export type ActivityTab = 'unread' | 'all';

export const ACTORS: readonly { value: ActivityFilter['actor']; label: string }[] = [
  { value: 'all', label: 'Anyone' },
  { value: 'agents', label: 'Agents' },
  { value: 'you', label: 'You' },
  { value: 'github', label: 'GitHub' },
  { value: 'others', label: 'Others' },
];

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
  className,
}: {
  tab: ActivityTab;
  unread: number;
  onTab: (tab: ActivityTab) => void;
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
      className={cn('flex rounded-2xl bg-foreground/[0.06] p-1', className)}
    >
      {tabs.map((item) => {
        const selected = item.value === tab;
        return (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-label={item.label}
            aria-description={item.count ? unreadLabel(item.count) : undefined}
            data-activity-tab={item.value}
            onClick={() => {
              if (selected) return;
              haptics.selection();
              onTab(item.value);
            }}
            className={cn(
              'relative flex min-h-9 flex-1 items-center justify-center gap-1.5 rounded-xl px-4 font-medium text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
              selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {selected && (
              <motion.span
                aria-hidden
                layoutId={pill}
                transition={reduced ? { duration: 0 } : springs.snappy}
                className="segment-chosen absolute inset-0 rounded-xl"
              />
            )}
            <span className="relative">{item.label}</span>
            {item.count !== undefined && item.count > 0 && (
              <span
                aria-hidden
                data-unread-count=""
                className="relative flex h-5 min-w-5 items-center justify-center rounded-full bg-brand px-1.5 font-semibold text-[0.6875rem] text-brand-foreground tabular-nums"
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
}: {
  label: string;
  value: T;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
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
            'flex h-9 max-w-56 items-center gap-1.5 rounded-full px-3 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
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
                'flex min-h-10 items-center gap-2 rounded-full px-3.5 text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring',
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

import type { Reminder } from '@throw/shared';
import { AlarmClock, Bell, Repeat, X } from 'lucide-react';
import { useHour12 } from '@/lib/clock';
import { haptics } from '@/lib/haptics';
import {
  canSnooze,
  describeReminder,
  isReminderPast,
  reminderLabel,
  useReminderClock,
} from '@/lib/reminderFormat';
import { cn } from '@/lib/utils';

type Props = {
  reminder: Reminder;
  /** Opens the reminder to change it. */
  onEdit?: (trigger: HTMLElement) => void;
  /** Puts it off by the user's snooze length, offered once it has rung. */
  onSnooze?: () => void;
  /** Clears it. */
  onClear?: () => void;
  className?: string;
};

const pill =
  'relative inline-flex min-h-8 items-center gap-1.5 rounded-full bg-foreground/[0.07] px-3 text-xs outline-none transition-colors after:absolute after:inset-x-0 after:-inset-y-1.5 hover:bg-foreground/[0.11] focus-visible:ring-[3px] focus-visible:ring-ring/60';

/**
 * When the signed-in user's reminder on a task rings, under its title as Catch shows a note's.
 * One that has rung and has none left is struck through. Its time opens it; Snooze appears
 * once it has rung, and the cross clears it.
 */
export function ReminderChip({ reminder, onEdit, onSnooze, onClear, className }: Props) {
  // Redraws the time when the clock setting changes, and when its time comes.
  useHour12();
  useReminderClock();
  const past = isReminderPast(reminder);
  const Icon = reminder.recurrence ? Repeat : Bell;
  const label = reminderLabel(reminder);
  const time = (
    <>
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className={cn('min-w-0 truncate tabular-nums', past && 'line-through')}>
        {describeReminder(reminder)}
      </span>
    </>
  );
  return (
    <div
      data-reminder-chip=""
      className={cn('flex max-w-full flex-wrap items-center gap-1.5', className)}
    >
      {onEdit ? (
        <button
          type="button"
          aria-label={`${label}. Change`}
          onClick={(event) => {
            haptics.toggle();
            onEdit(event.currentTarget);
          }}
          className={cn(pill, 'min-w-0 max-w-full', past && 'text-muted-foreground')}
        >
          {time}
        </button>
      ) : (
        <span
          role="img"
          aria-label={label}
          className={cn(pill, 'min-w-0 max-w-full', past && 'text-muted-foreground')}
        >
          {time}
        </span>
      )}
      {onSnooze && canSnooze(reminder) && (
        <button
          type="button"
          onClick={() => {
            haptics.success();
            onSnooze();
          }}
          className={pill}
        >
          <AlarmClock className="size-3 shrink-0" aria-hidden />
          Snooze
        </button>
      )}
      {onClear && (
        <button
          type="button"
          aria-label="Clear reminder"
          onClick={() => {
            haptics.warning();
            onClear();
          }}
          className={cn(pill, 'size-8 justify-center px-0 text-muted-foreground')}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

import {
  instantToLocal,
  type Recurrence,
  type Reminder,
  type ReminderTimes,
  reminderFireTime,
  reminderZone,
} from '@throw/shared';
import { useSyncExternalStore } from 'react';
import { formatTime } from './clock';
import { deviceTimeZone, reminderClockZone } from './timeZones';

/** How reminders read (ADR 0021): their times, repeats and quick choices, apart from storage. */

/** The wall clock on this device at an instant, as reminders store times. */
export const deviceLocalTime = (instant: Date) => instantToLocal(instant, deviceTimeZone());

const clockListeners = new Set<() => void>();
let clockTimer: ReturnType<typeof setInterval> | undefined;
let clockTick = 0;
function subscribeToClock(listener: () => void) {
  clockListeners.add(listener);
  clockTimer ??= setInterval(() => {
    clockTick += 1;
    for (const each of clockListeners) each();
  }, 30_000);
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0) {
      clearInterval(clockTimer);
      clockTimer = undefined;
    }
  };
}

/**
 * Redraws what shows a reminder's time as time passes: "Today" becomes "Yesterday" and a
 * reminder becomes a past one without any row changing, least of all offline.
 */
export const useReminderClock = () => useSyncExternalStore(subscribeToClock, () => clockTick);

/** When a reminder next rings, as the server rings it, or null when it has none left. */
export function reminderTime(reminder: Reminder): Date | null {
  return reminderFireTime(reminder, reminderZone(reminder, reminderClockZone()));
}

/** A reminder with nothing left to ring for: it shows struck through until it is reset. */
export const isReminderPast = (reminder: Reminder, now = new Date()) => {
  const time = reminderTime(reminder);
  return time === null || time.getTime() < now.getTime() - 60_000;
};

/** When a reminder that was put off rings again, while that is still ahead. */
export const activeSnooze = (reminder: Reminder | undefined, now = new Date()) =>
  reminder?.snoozedUntil && reminder.snoozedUntil > now ? reminder.snoozedUntil : null;

/** Rang within the last day and not put off since: Snooze is what it is likely wanted for. */
export const canSnooze = (reminder: Reminder | undefined, now = new Date()) =>
  !!reminder?.lastFiredAt &&
  now.getTime() - reminder.lastFiredAt.getTime() < 24 * 60 * 60 * 1000 &&
  !activeSnooze(reminder, now);

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const yearFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

/** A time of day (`HH:MM`) as this device writes times: "8:00 AM" or "08:00". */
export function formatTimeOfDay(time: string) {
  const [hour = 0, minute = 0] = time.split(':').map(Number);
  return formatTime(new Date(2000, 0, 1, hour, minute));
}

/** "Today, 9:00", "Tomorrow, 9:00", "Fri, 9:00", "Oct 12, 9:00". */
export function formatReminderTime(time: Date, now = new Date()) {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const days = (time.getTime() - now.getTime()) / 86_400_000;
  const day = sameDay(time, now)
    ? 'Today'
    : sameDay(time, tomorrow)
      ? 'Tomorrow'
      : sameDay(time, yesterday)
        ? 'Yesterday'
        : days > 0 && days < 6
          ? weekdayFormat.format(time)
          : time.getFullYear() === now.getFullYear()
            ? dayFormat.format(time)
            : yearFormat.format(time);
  return `${day}, ${formatTime(time)}`;
}

/** The time a reminder shows: when it rings next, or when it last did. */
export function describeReminder(reminder: Reminder, now = new Date()) {
  const time =
    reminderTime(reminder) ??
    reminder.lastFiredAt ??
    reminderFireTime(
      { nextAt: reminder.startsAt, snoozedUntil: null },
      reminderZone(reminder, reminderClockZone()),
    );
  return time ? formatReminderTime(time, now) : '';
}

export const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const ORDINALS: Record<number, string> = {
  1: 'first',
  2: 'second',
  3: 'third',
  4: 'fourth',
  [-1]: 'last',
};
export const ordinalName = (ordinal: number) => ORDINALS[ordinal] ?? '';

const UNITS = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' } as const;
const NAMES = { daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' } as const;

/** "Daily", "Every 2 weeks on Mon, Thu", "Monthly on the second Tuesday". */
export function describeRecurrence(recurrence: Recurrence) {
  const { frequency, interval } = recurrence;
  let text = interval === 1 ? NAMES[frequency] : `Every ${interval} ${UNITS[frequency]}s`;
  if (frequency === 'weekly' && recurrence.weekdays.length > 0) {
    const days = [...recurrence.weekdays].sort((a, b) => a - b);
    text += ` on ${days.map((day) => WEEKDAYS[day]?.slice(0, 3)).join(', ')}`;
  }
  if (frequency === 'monthly' && recurrence.weekdayOfMonth) {
    const { ordinal, weekday } = recurrence.weekdayOfMonth;
    text += ` on the ${ordinalName(ordinal)} ${WEEKDAYS[weekday]}`;
  }
  return text;
}

/** What a reminder says aloud: "Reminder: Today, 9:00, daily". */
export function reminderLabel(reminder: Reminder, now = new Date()) {
  const past = isReminderPast(reminder, now);
  return `${past ? 'Past reminder' : 'Reminder'}: ${describeReminder(reminder, now)}${
    reminder.recurrence ? `, ${describeRecurrence(reminder.recurrence).toLowerCase()}` : ''
  }`;
}

const dateOf = (date: Date) => deviceLocalTime(date).slice(0, 10);

/** The days a reminder is usually for, as dates on this device's calendar. */
export function quickReminderDays(now: Date) {
  const day = (offset: number) =>
    dateOf(new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12));
  return [
    { label: 'Today', date: day(0) },
    { label: 'Tomorrow', date: day(1) },
  ];
}

/** The user's quick times, in order through the day. */
export function quickReminderTimes(times: ReminderTimes) {
  return [
    { label: 'Morning', time: times.morning },
    { label: 'Afternoon', time: times.afternoon },
    { label: 'Evening', time: times.evening },
  ];
}

/** The first quick day and time still ahead: what a new reminder starts as. */
export function defaultReminderStart(now: Date, times: ReminderTimes) {
  const nowTime = deviceLocalTime(now).slice(11);
  // Nothing makes Morning come before Evening in a user's settings.
  const later = quickReminderTimes(times)
    .sort((a, b) => a.time.localeCompare(b.time))
    .find((option) => option.time > nowTime);
  const [today, tomorrow] = quickReminderDays(now);
  return later ? `${today?.date}T${later.time}` : `${tomorrow?.date}T${times.morning}`;
}

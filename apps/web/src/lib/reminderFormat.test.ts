import type { Reminder } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeSnooze,
  canSnooze,
  defaultReminderStart,
  describeRecurrence,
  formatReminderTime,
  isReminderPast,
  quickReminderDays,
} from './reminderFormat';

vi.mock('./timeZones', async (original) => ({
  ...(await original<typeof import('./timeZones')>()),
  deviceTimeZone: () => 'UTC',
}));

afterEach(() => vi.useRealTimers());

const reminder: Reminder = {
  taskId: '0199a0a0-0000-7000-8000-000000000000',
  workspaceId: '0199a0a0-0000-7000-8000-000000000001',
  userId: 'user-1',
  kind: 'time',
  startsAt: '2026-10-05T09:00',
  timeZone: null,
  recurrence: null,
  nextAt: '2026-10-05T09:00',
  snoozedUntil: null,
  lastFiredAt: null,
};
const times = { morning: '08:00', afternoon: '13:00', evening: '18:00' };

describe('reminder wording', () => {
  it('names the day relative to today', () => {
    const now = new Date(2026, 9, 4, 12);
    expect(formatReminderTime(new Date(2026, 9, 4, 18), now)).toMatch(/^Today, /);
    expect(formatReminderTime(new Date(2026, 9, 5, 9), now)).toMatch(/^Tomorrow, /);
    expect(formatReminderTime(new Date(2026, 9, 3, 9), now)).toMatch(/^Yesterday, /);
  });

  it('describes repeats', () => {
    const repeat = { interval: 1, weekdays: [], weekdayOfMonth: null, until: null, count: null };
    expect(describeRecurrence({ ...repeat, frequency: 'daily' })).toBe('Daily');
    expect(
      describeRecurrence({ ...repeat, frequency: 'weekly', interval: 2, weekdays: [4, 1] }),
    ).toBe('Every 2 weeks on Mon, Thu');
    expect(
      describeRecurrence({
        ...repeat,
        frequency: 'monthly',
        weekdayOfMonth: { ordinal: 2, weekday: 2 },
      }),
    ).toBe('Monthly on the second Tuesday');
  });
});

describe('reminder state', () => {
  it('is past once nothing is left to ring, or its time has gone', () => {
    const now = new Date('2026-10-04T12:00:00Z');
    expect(isReminderPast(reminder, now)).toBe(false);
    expect(isReminderPast({ ...reminder, nextAt: null }, now)).toBe(true);
    expect(isReminderPast(reminder, new Date('2026-10-05T09:02:00Z'))).toBe(true);
    // A snooze still ahead keeps a spent one current.
    expect(
      isReminderPast(
        { ...reminder, nextAt: null, snoozedUntil: new Date('2026-10-04T12:30:00Z') },
        now,
      ),
    ).toBe(false);
  });

  it('can be snoozed within a day of ringing, unless already put off', () => {
    const now = new Date('2026-10-04T12:00:00Z');
    const rang = { ...reminder, lastFiredAt: new Date('2026-10-04T11:00:00Z') };
    expect(canSnooze(reminder, now)).toBe(false);
    expect(canSnooze(rang, now)).toBe(true);
    expect(canSnooze({ ...rang, lastFiredAt: new Date('2026-10-02T11:00:00Z') }, now)).toBe(false);
    const snoozed = { ...rang, snoozedUntil: new Date('2026-10-04T12:30:00Z') };
    expect(activeSnooze(snoozed, now)).toEqual(snoozed.snoozedUntil);
    expect(canSnooze(snoozed, now)).toBe(false);
  });

  it('starts a new reminder at the next quick time still ahead today, or tomorrow morning', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-04T10:00:00Z'));
    const [today, tomorrow] = quickReminderDays(new Date());
    expect(defaultReminderStart(new Date(), times)).toBe(`${today?.date}T13:00`);
    vi.setSystemTime(new Date('2026-10-04T20:00:00Z'));
    expect(defaultReminderStart(new Date(), times)).toBe(`${tomorrow?.date}T08:00`);
  });
});

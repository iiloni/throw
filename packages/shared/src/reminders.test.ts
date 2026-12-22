import { describe, expect, it } from 'vitest';
import {
  ALARM_TIMES,
  advanceReminder,
  firstPending,
  instantToLocal,
  localTimeSchema,
  localToInstant,
  nextOccurrence,
  pushSubscriptionSchema,
  type Recurrence,
  recurrenceSchema,
  remainingCount,
  reminderAlarm,
  reminderFireTime,
  reminderText,
  reminderZone,
} from './reminders';

const repeat = (recurrence: Partial<Recurrence> & Pick<Recurrence, 'frequency'>) =>
  recurrenceSchema.parse({ interval: 1, ...recurrence });

/** The first `count` occurrences of a schedule. */
function take(startsAt: string, recurrence: Recurrence | null, count: number) {
  const found: string[] = [];
  let after: string | null = null;
  while (found.length < count) {
    const next = nextOccurrence({ startsAt, recurrence }, after);
    if (next === null) break;
    found.push(next);
    after = next;
  }
  return found;
}

describe('local times', () => {
  it('accepts real dates and times only', () => {
    expect(localTimeSchema.safeParse('2026-02-28T09:00').success).toBe(true);
    expect(localTimeSchema.safeParse('2024-02-29T23:59').success).toBe(true);
    expect(localTimeSchema.safeParse('2026-02-29T09:00').success).toBe(false);
    expect(localTimeSchema.safeParse('2026-13-01T09:00').success).toBe(false);
    expect(localTimeSchema.safeParse('2026-01-01T24:00').success).toBe(false);
    expect(localTimeSchema.safeParse('2026-01-01 09:00').success).toBe(false);
  });

  it('converts between a wall clock and an instant in a zone', () => {
    expect(localToInstant('2026-07-01T09:00', 'America/New_York').toISOString()).toBe(
      '2026-07-01T13:00:00.000Z',
    );
    expect(localToInstant('2026-01-01T09:00', 'Asia/Kolkata').toISOString()).toBe(
      '2026-01-01T03:30:00.000Z',
    );
    expect(instantToLocal(new Date('2026-07-01T13:00:00Z'), 'America/New_York')).toBe(
      '2026-07-01T09:00',
    );
    expect(instantToLocal(new Date('2026-01-01T00:30:00Z'), 'Pacific/Auckland')).toBe(
      '2026-01-01T13:30',
    );
  });

  it('moves a time the clocks skip to after the change', () => {
    // 02:30 does not happen on 2026-03-08 in New York: 02:00 EST becomes 03:00 EDT.
    expect(localToInstant('2026-03-08T02:30', 'America/New_York').toISOString()).toBe(
      '2026-03-08T07:30:00.000Z',
    );
    // Clocks go forward at 02:00 in Sydney on 2026-10-04.
    expect(localToInstant('2026-10-04T02:30', 'Australia/Sydney').toISOString()).toBe(
      '2026-10-03T16:30:00.000Z',
    );
  });

  it('takes the first of a time the clocks show twice', () => {
    // 01:30 happens twice on 2026-11-01 in New York; the first is still daylight time.
    expect(localToInstant('2026-11-01T01:30', 'America/New_York').toISOString()).toBe(
      '2026-11-01T05:30:00.000Z',
    );
  });
});

describe('nextOccurrence', () => {
  it('rings once without a recurrence', () => {
    const schedule = { startsAt: '2026-10-05T09:00', recurrence: null };
    expect(nextOccurrence(schedule, null)).toBe('2026-10-05T09:00');
    expect(nextOccurrence(schedule, '2026-10-05T08:59')).toBe('2026-10-05T09:00');
    expect(nextOccurrence(schedule, '2026-10-05T09:00')).toBeNull();
  });

  it('repeats every few days', () => {
    expect(take('2026-12-30T08:00', repeat({ frequency: 'daily', interval: 2 }), 3)).toEqual([
      '2026-12-30T08:00',
      '2027-01-01T08:00',
      '2027-01-03T08:00',
    ]);
  });

  it('repeats on chosen weekdays, starting from the start', () => {
    // 2026-10-07 is a Wednesday. Monday of that week is before the start.
    const recurrence = repeat({ frequency: 'weekly', weekdays: [5, 1] });
    expect(take('2026-10-07T09:00', recurrence, 4)).toEqual([
      '2026-10-09T09:00',
      '2026-10-12T09:00',
      '2026-10-16T09:00',
      '2026-10-19T09:00',
    ]);
  });

  it('repeats on the start weekday every other week', () => {
    expect(take('2026-10-07T09:00', repeat({ frequency: 'weekly', interval: 2 }), 3)).toEqual([
      '2026-10-07T09:00',
      '2026-10-21T09:00',
      '2026-11-04T09:00',
    ]);
  });

  it('falls on the last day of months too short for the date', () => {
    expect(take('2027-01-31T10:00', repeat({ frequency: 'monthly' }), 4)).toEqual([
      '2027-01-31T10:00',
      '2027-02-28T10:00',
      '2027-03-31T10:00',
      '2027-04-30T10:00',
    ]);
  });

  it('repeats on the nth weekday of the month', () => {
    const second = repeat({ frequency: 'monthly', weekdayOfMonth: { ordinal: 2, weekday: 2 } });
    expect(take('2026-10-01T18:00', second, 3)).toEqual([
      '2026-10-13T18:00',
      '2026-11-10T18:00',
      '2026-12-08T18:00',
    ]);
    const last = repeat({ frequency: 'monthly', weekdayOfMonth: { ordinal: -1, weekday: 5 } });
    expect(take('2026-10-31T18:00', last, 3)).toEqual([
      '2026-11-27T18:00',
      '2026-12-25T18:00',
      '2027-01-29T18:00',
    ]);
  });

  it('keeps a leap day reminder at the end of February', () => {
    expect(take('2024-02-29T12:00', repeat({ frequency: 'yearly' }), 5).at(-1)).toBe(
      '2028-02-29T12:00',
    );
    expect(take('2024-02-29T12:00', repeat({ frequency: 'yearly' }), 2)[1]).toBe(
      '2025-02-28T12:00',
    );
  });

  it('stops after a count or a date', () => {
    expect(take('2026-10-05T09:00', repeat({ frequency: 'daily', count: 2 }), 5)).toEqual([
      '2026-10-05T09:00',
      '2026-10-06T09:00',
    ]);
    expect(
      take('2026-10-05T09:00', repeat({ frequency: 'daily', until: '2026-10-07' }), 5),
    ).toEqual(['2026-10-05T09:00', '2026-10-06T09:00', '2026-10-07T09:00']);
  });

  it('stops at the last representable wall date', () => {
    const startsAt = '9999-12-31T09:00';
    expect(localToInstant(startsAt, 'UTC').toISOString()).toBe('9999-12-31T09:00:00.000Z');
    expect(
      nextOccurrence({ startsAt, recurrence: repeat({ frequency: 'daily' }) }, startsAt),
    ).toBeNull();
  });

  it('finds an occurrence far from the start', () => {
    expect(
      nextOccurrence(
        { startsAt: '2000-01-01T07:00', recurrence: repeat({ frequency: 'daily' }) },
        '2026-10-05T07:00',
      ),
    ).toBe('2026-10-06T07:00');
  });
});

describe('reminder timing', () => {
  const daily = { startsAt: '2026-10-01T09:00', recurrence: repeat({ frequency: 'daily' }) };

  it('reads a floating reminder where the user is and a fixed one where it was made', () => {
    expect(reminderZone({ timeZone: null }, 'Asia/Tokyo')).toBe('Asia/Tokyo');
    expect(reminderZone({ timeZone: null }, null)).toBe('UTC');
    expect(reminderZone({ timeZone: 'Europe/London' }, 'Asia/Tokyo')).toBe('Europe/London');
  });

  it('waits for the first occurrence that has not passed', () => {
    const now = new Date('2026-10-05T13:00:30Z'); // 09:00:30 in New York
    expect(firstPending(daily, 'America/New_York', now)).toBe('2026-10-05T09:00');
    expect(firstPending(daily, 'Europe/London', now)).toBe('2026-10-06T09:00');
    expect(
      firstPending({ startsAt: '2026-10-01T09:00', recurrence: null }, 'Europe/London', now),
    ).toBeNull();
  });

  it('counts a time the clocks show twice as passed after its first showing', () => {
    // 01:30 on 2026-11-01 in New York is 05:30Z and, an hour later, 06:30Z.
    const schedule = { startsAt: '2026-11-01T01:30', recurrence: null };
    const zone = 'America/New_York';
    expect(firstPending(schedule, zone, new Date('2026-11-01T05:29:00Z'))).toBe('2026-11-01T01:30');
    expect(firstPending(schedule, zone, new Date('2026-11-01T06:30:00Z'))).toBeNull();
    expect(
      firstPending(
        { ...daily, startsAt: '2026-10-01T01:30' },
        zone,
        new Date('2026-11-01T06:30:00Z'),
      ),
    ).toBe('2026-11-02T01:30');
  });

  it('skips a missed repeat whose first showing passed before the clock went back', () => {
    const nextAt = '2026-10-31T01:30';
    expect(
      advanceReminder(
        { ...daily, startsAt: nextAt, nextAt, snoozedUntil: null },
        'America/New_York',
        new Date('2026-11-01T06:15:00Z'),
      ).nextAt,
    ).toBe('2026-11-02T01:30');
  });

  it('rings at the snooze before the occurrence', () => {
    const snoozedUntil = new Date('2026-10-05T10:00:00Z');
    expect(reminderFireTime({ nextAt: '2026-10-06T09:00', snoozedUntil }, 'UTC')).toBe(
      snoozedUntil,
    );
    expect(
      reminderFireTime({ nextAt: '2026-10-06T09:00', snoozedUntil: null }, 'UTC')?.toISOString(),
    ).toBe('2026-10-06T09:00:00.000Z');
    expect(reminderFireTime({ nextAt: null, snoozedUntil: null }, 'UTC')).toBeNull();
  });

  it('moves on to the next occurrence once it has rung', () => {
    const now = new Date('2026-10-05T09:00:05Z');
    expect(
      advanceReminder({ ...daily, nextAt: '2026-10-05T09:00', snoozedUntil: null }, 'UTC', now),
    ).toEqual({ nextAt: '2026-10-06T09:00', snoozedUntil: null });
    expect(
      advanceReminder(
        {
          startsAt: '2026-10-05T09:00',
          recurrence: null,
          nextAt: '2026-10-05T09:00',
          snoozedUntil: null,
        },
        'UTC',
        now,
      ),
    ).toEqual({ nextAt: null, snoozedUntil: null });
  });

  it('skips the occurrences missed while nothing could ring', () => {
    const now = new Date('2026-10-08T15:00:00Z');
    expect(
      advanceReminder({ ...daily, nextAt: '2026-10-05T09:00', snoozedUntil: null }, 'UTC', now),
    ).toEqual({ nextAt: '2026-10-09T09:00', snoozedUntil: null });
  });

  it('spends a snooze without skipping an occurrence still ahead', () => {
    const now = new Date('2026-10-05T10:00:00Z');
    expect(
      advanceReminder({ ...daily, nextAt: '2026-10-06T09:00', snoozedUntil: now }, 'UTC', now),
    ).toEqual({ nextAt: '2026-10-06T09:00', snoozedUntil: null });
  });
});

describe('remainingCount', () => {
  const daily = {
    startsAt: '2026-10-01T09:00',
    recurrence: repeat({ frequency: 'daily', count: 10 }),
  };

  it('counts the times still to come, the next one included', () => {
    expect(remainingCount({ ...daily, nextAt: '2026-10-01T09:00' })).toBe(10);
    expect(remainingCount({ ...daily, nextAt: '2026-10-04T09:00' })).toBe(7);
    expect(remainingCount({ ...daily, nextAt: '2026-10-10T09:00' })).toBe(1);
    expect(remainingCount({ ...daily, nextAt: null })).toBe(0);
  });

  it('counts the days of a week apart', () => {
    // Thursdays and Mondays from Thursday the 1st: the 1st, 5th, 8th, 12th...
    const weekly = {
      startsAt: '2026-10-01T09:00',
      recurrence: repeat({ frequency: 'weekly', weekdays: [1, 4], count: 6 }),
    };
    expect(remainingCount({ ...weekly, nextAt: '2026-10-12T09:00' })).toBe(3);
  });

  it('is null for a repeat that is not counted', () => {
    expect(
      remainingCount({ ...daily, recurrence: repeat({ frequency: 'daily' }), nextAt: null }),
    ).toBeNull();
    expect(remainingCount({ startsAt: daily.startsAt, recurrence: null, nextAt: null })).toBeNull();
  });
});

describe('what the server accepts', () => {
  it('turns away an end date the calendar does not have', () => {
    const until = (value: string) =>
      recurrenceSchema.safeParse({ frequency: 'daily', interval: 1, until: value }).success;
    expect(until('2028-02-29')).toBe(true);
    expect(until('2026-02-31')).toBe(false);
    expect(until('2026-13-01')).toBe(false);
  });

  it('checks the wire format of browser push keys', () => {
    const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
    // A generated uncompressed P-256 public point, in browser base64url form.
    const keys = {
      p256dh:
        'BOFBJAwXEDXT89X9j2IB_j90SliaWYQGQgIcCu-Fb6wCwEu4qcF2UUmlqQbWOe1GeOJ5W1xa_yi73cjRPl0D-Fg',
      auth: 'A'.repeat(22),
    };
    const accepts = (changed: object) =>
      pushSubscriptionSchema.safeParse({ endpoint, keys: { ...keys, ...changed } }).success;
    expect(accepts({})).toBe(true);
    expect(accepts({ p256dh: 'BPk' })).toBe(false);
    expect(accepts({ auth: `${keys.auth}==` })).toBe(false);
  });
});

describe('alarms for the Android app', () => {
  const taskId = '0199a0a0-0000-7000-8000-000000000000';
  const base = {
    taskId,
    startsAt: '2026-10-01T09:00',
    recurrence: null,
    nextAt: '2026-10-01T09:00',
    snoozedUntil: null,
    timeZone: null,
  };

  it('gives a one-off its time and leaves the zone to the phone when it follows the user', () => {
    expect(reminderAlarm(base, 'Call the dentist\nAsk about Friday')).toEqual({
      taskId,
      title: 'Call the dentist',
      body: 'Ask about Friday',
      times: ['2026-10-01T09:00'],
      timeZone: null,
      snoozedUntil: null,
    });
    expect(reminderAlarm({ ...base, timeZone: 'Europe/London' }, '')?.timeZone).toBe(
      'Europe/London',
    );
  });

  it('gives a repeat its coming times from the one it waits for, up to the limit', () => {
    const daily = {
      ...base,
      recurrence: repeat({ frequency: 'daily' }),
      nextAt: '2026-10-05T09:00',
    };
    const alarm = reminderAlarm(daily, 'Water the plants');
    expect(alarm?.times).toHaveLength(ALARM_TIMES);
    expect(alarm?.times.slice(0, 2)).toEqual(['2026-10-05T09:00', '2026-10-06T09:00']);
    const counted = { ...daily, recurrence: repeat({ frequency: 'daily', count: 6 }) };
    expect(reminderAlarm(counted, '')?.times).toEqual(['2026-10-05T09:00', '2026-10-06T09:00']);
  });

  it('has none for a reminder with nothing left, unless it is snoozed', () => {
    expect(reminderAlarm({ ...base, nextAt: null }, '')).toBeNull();
    const snoozedUntil = new Date('2026-10-01T10:00:00Z');
    expect(reminderAlarm({ ...base, nextAt: null, snoozedUntil }, '')).toMatchObject({
      times: [],
      snoozedUntil: snoozedUntil.getTime(),
    });
  });

  it('names a task without text and does not cut an emoji in half', () => {
    expect(reminderText('  \n')).toEqual({ title: 'Reminder', body: '' });
    expect(reminderText('😀'.repeat(100)).title).toBe(`${'😀'.repeat(79)}…`);
  });
});

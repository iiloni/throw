import { fireEvent, render, screen } from '@testing-library/react';
import type { Reminder } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReminderChip } from './ReminderChip';

// The time's wording depends on the machine's language and clock, so only its day is fixed.

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-04T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const reminder: Reminder = {
  taskId: '0199a0a0-0000-7000-8000-000000000000',
  workspaceId: '0199a0a0-0000-7000-8000-000000000001',
  userId: 'user-1',
  kind: 'time',
  startsAt: '2026-10-05T09:00',
  timeZone: 'UTC',
  recurrence: null,
  nextAt: '2026-10-05T09:00',
  snoozedUntil: null,
  lastFiredAt: null,
};

describe('ReminderChip', () => {
  it('shows when the reminder rings, and opens it to change it', () => {
    const onEdit = vi.fn();
    render(<ReminderChip reminder={reminder} onEdit={onEdit} onClear={vi.fn()} />);
    const time = screen.getByRole('button', { name: /^Reminder: Tomorrow, 9:00.*\. Change$/ });
    expect(time).toHaveTextContent(/^Tomorrow, 9:00/);
    fireEvent.click(time);
    expect(onEdit).toHaveBeenCalledWith(time);
    // Nothing has rung, so there is nothing to put off.
    expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull();
  });

  it('names a repeat and clears the reminder', () => {
    const onClear = vi.fn();
    render(
      <ReminderChip
        reminder={{
          ...reminder,
          recurrence: {
            frequency: 'weekly',
            interval: 1,
            weekdays: [1],
            weekdayOfMonth: null,
            until: null,
            count: null,
          },
        }}
        onClear={onClear}
      />,
    );
    expect(screen.getByRole('img')).toHaveAccessibleName(
      /^Reminder: Tomorrow, 9:00.*, weekly on mon$/,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear reminder' }));
    expect(onClear).toHaveBeenCalled();
  });

  it('offers Snooze once it has rung, and not again while put off', () => {
    const onSnooze = vi.fn();
    const rang = { ...reminder, nextAt: null, lastFiredAt: new Date('2026-10-04T11:50:00Z') };
    const { rerender } = render(<ReminderChip reminder={rang} onSnooze={onSnooze} />);
    // Rung and with nothing left, it is struck through.
    expect(screen.getByRole('img')).toHaveAccessibleName(/^Past reminder: Today, 11:50/);
    fireEvent.click(screen.getByRole('button', { name: 'Snooze' }));
    expect(onSnooze).toHaveBeenCalled();
    rerender(
      <ReminderChip
        reminder={{ ...rang, snoozedUntil: new Date('2026-10-04T12:30:00Z') }}
        onSnooze={onSnooze}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Snooze' })).toBeNull();
  });
});

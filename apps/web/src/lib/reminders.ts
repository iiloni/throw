import { firstPending, reminderZone, type SaveReminder, type Task } from '@throw/shared';
import { toast } from 'sonner';
import { remindersCollection, signedInUserId, write } from './collections';
import { reminderClockZone } from './timeZones';

/**
 * Personal time reminders (ADR 0021): one per task for the signed-in user, synced to their
 * devices and rung by the server through Web Push. These actions write through the outbox,
 * so a reminder is set, snoozed or cleared offline and sent when the server is back.
 */

export type ReminderInput = Pick<SaveReminder, 'startsAt' | 'timeZone' | 'recurrence'>;

/** A repeat written the same whatever order its keys come in, as jsonb does not keep it. */
const canonical = (value: unknown) =>
  JSON.stringify(value, (_key, part: unknown) =>
    part && typeof part === 'object' && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => a.localeCompare(b)))
      : part,
  );

/**
 * Sets or replaces a task's reminder. The server works out what it waits for; the same sum is
 * done here so the task shows its reminder at once, and offline.
 */
export function setReminder(task: Pick<Task, 'id' | 'workspaceId'>, input: ReminderInput) {
  const { startsAt, timeZone, recurrence } = input;
  const schedule = { startsAt, timeZone, recurrence };
  const zone = reminderZone(schedule, reminderClockZone());
  const changes = {
    ...schedule,
    nextAt: firstPending(schedule, zone, new Date()),
    snoozedUntil: null,
  };
  const existing = remindersCollection.get(task.id);
  // As the server does: a new schedule has not rung, so there is nothing to snooze until it does.
  const rescheduled =
    !existing ||
    existing.startsAt !== startsAt ||
    existing.timeZone !== timeZone ||
    canonical(existing.recurrence) !== canonical(recurrence);
  return write(() => {
    if (existing) {
      remindersCollection.update(task.id, (draft) =>
        Object.assign(draft, changes, rescheduled ? { lastFiredAt: null } : {}),
      );
    } else {
      remindersCollection.insert({
        ...changes,
        taskId: task.id,
        workspaceId: task.workspaceId,
        userId: signedInUserId ?? '',
        kind: 'time',
        lastFiredAt: null,
      });
    }
  });
}

/** Puts a reminder off until `until`, leaving its schedule as it is. */
export function snoozeReminder(taskId: string, until: Date) {
  if (!remindersCollection.has(taskId)) return;
  return write(() =>
    remindersCollection.update(taskId, (draft) => {
      draft.snoozedUntil = until;
    }),
  );
}

/** Clears a task's reminder, with a way to put it back. */
export function removeReminder(taskId: string) {
  const reminder = remindersCollection.get(taskId);
  if (!reminder) return;
  write(() => remindersCollection.delete(taskId));
  toast('Reminder removed', {
    action: {
      label: 'Undo',
      onClick: () => {
        try {
          setReminder({ id: taskId, workspaceId: reminder.workspaceId }, reminder);
          // Setting one starts it afresh; a snooze still ahead is put back.
          const snoozed = reminder.snoozedUntil;
          if (snoozed && snoozed.getTime() > Date.now()) snoozeReminder(taskId, snoozed);
        } catch {
          // The task may have gone meanwhile.
        }
      },
    },
  });
}

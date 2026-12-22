import { advanceReminder, reminderFireTime, reminderText, reminderZone } from '@throw/shared';
import { asc, eq, lte } from 'drizzle-orm';
import { isRestoring, withLiveDatabase } from '../backups/service';
import { db } from '../db/client';
import { reminderSettings, reminders } from '../db/schema';
import { env } from '../env';
import { notifyUser } from '../push';
import { activeReminders, personalReminder } from './data';

const LATE_MS = 24 * 60 * 60 * 1000;
const TICK_MS = 10_000;

/** Commit one occurrence before sending. Another worker or restart cannot claim it again. */
async function claimDue(now: Date) {
  return db.transaction(async (tx) => {
    const [row] = await activeReminders(tx, lte(reminders.fireAt, now))
      .orderBy(asc(reminders.fireAt))
      .limit(1)
      // Lock the task, its effective parent and the project through the claim as well.
      .for('no key update', { skipLocked: true });
    if (!row) return;
    const { reminder, title } = row;
    const [settings] = await tx
      .select({ timeZone: reminderSettings.timeZone })
      .from(reminderSettings)
      .where(eq(reminderSettings.userId, reminder.userId));
    const zone = reminderZone(reminder, settings?.timeZone);
    const next = advanceReminder(reminder, zone, now);
    const ring = now.getTime() - reminder.fireAt!.getTime() <= LATE_MS;
    await tx
      .update(reminders)
      .set({ ...next, fireAt: reminderFireTime(next, zone), ...(ring ? { lastFiredAt: now } : {}) })
      .where(personalReminder(reminder.userId, reminder.taskId));
    return { ring, userId: reminder.userId, taskId: reminder.taskId, title };
  });
}

export async function fireDueReminders(now = new Date(), stopped = () => false) {
  await withLiveDatabase(async () => {
    while (!stopped() && !isRestoring()) {
      const due = await claimDue(now);
      if (!due || isRestoring()) return;
      if (due.ring) {
        await notifyUser(due.userId, {
          type: 'reminder',
          taskId: due.taskId,
          ...reminderText(due.title),
        }).catch((error: unknown) => console.error('Could not deliver a task reminder.', error));
      }
    }
  });
}

export function startReminderSchedule() {
  let stopped = env.NODE_ENV === 'test';
  let running: Promise<void> | undefined;
  function tick() {
    if (stopped || running) return;
    running = fireDueReminders(new Date(), () => stopped)
      .catch((error: unknown) => console.error('Could not check reminders', error))
      .finally(() => {
        running = undefined;
      });
  }
  const timer = stopped ? undefined : setInterval(tick, TICK_MS).unref();
  tick();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await running;
    },
  };
}

import { isDeepStrictEqual } from 'node:util';
import { zValidator } from '@hono/zod-validator';
import {
  DEFAULT_REMINDER_TIMES,
  DEFAULT_SNOOZE_MINUTES,
  firstPending,
  notificationSnoozeSchema,
  type ReminderAlarms,
  type ReminderSettings,
  reminderAlarm,
  reminderFireTime,
  reminderZone,
  reportTimeZoneSchema,
  saveReminderSchema,
  saveReminderSettingsSchema,
  snoozeMinutesSchema,
} from '@throw/shared';
import { and, eq, getTableColumns, isNotNull, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db, type Transaction } from '../db/client';
import { reminderSettings, reminders, tasks, workspaceMembers } from '../db/schema';
import { lastWriter } from '../lib/lastWriter';
import { requireUser } from '../lib/requireUser';
import { currentTxid } from '../lib/txid';
import { activeReminders, personalReminder } from '../reminders/data';

const taskParam = zValidator('param', z.object({ taskId: z.uuid() }));

async function memberTask(tx: Transaction, userId: string, taskId: string) {
  const [task] = await tx
    .select({ workspaceId: tasks.workspaceId })
    .from(tasks)
    .innerJoin(
      workspaceMembers,
      and(eq(workspaceMembers.workspaceId, tasks.workspaceId), eq(workspaceMembers.userId, userId)),
    )
    .where(eq(tasks.id, taskId))
    .for('key share');
  return task;
}

/** Even before the first zone report, serialize saves and travel for one account. */
async function lockSettings(tx: Transaction, userId: string) {
  await tx.insert(reminderSettings).values({ userId }).onConflictDoNothing();
  const [settings] = await tx
    .select({ ...getTableColumns(reminderSettings), writer: lastWriter(reminderSettings) })
    .from(reminderSettings)
    .where(eq(reminderSettings.userId, userId))
    .for('update');
  return settings!;
}

async function changeZone(tx: Transaction, userId: string, timeZone: string) {
  await tx.update(reminderSettings).set({ timeZone }).where(eq(reminderSettings.userId, userId));
  const floating = await tx
    .select()
    .from(reminders)
    .where(
      and(eq(reminders.userId, userId), isNull(reminders.timeZone), isNotNull(reminders.nextAt)),
    )
    .for('update');
  for (const reminder of floating) {
    if (reminder.snoozedUntil) continue; // Keep the instant chosen for a snooze.
    await tx
      .update(reminders)
      .set({ fireAt: reminderFireTime(reminder, timeZone) })
      .where(personalReminder(userId, reminder.taskId));
  }
}

export const reminderRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .get('/settings', async (c) => {
    const [row] = await db
      .select()
      .from(reminderSettings)
      .where(eq(reminderSettings.userId, c.get('user')!.id));
    return c.json({
      timeZone: row?.timeZone ?? null,
      times: row?.times ?? DEFAULT_REMINDER_TIMES,
      snoozeMinutes:
        snoozeMinutesSchema.safeParse(row?.snoozeMinutes).data ?? DEFAULT_SNOOZE_MINUTES,
    } satisfies ReminderSettings);
  })
  .put('/settings', zValidator('json', saveReminderSettingsSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { times, snoozeMinutes, timeZone } = c.req.valid('json');
    await db.transaction(async (tx) => {
      const settings = await lockSettings(tx, userId);
      if (!settings.timeZone) await changeZone(tx, userId, timeZone);
      await tx
        .update(reminderSettings)
        .set({ times, snoozeMinutes })
        .where(eq(reminderSettings.userId, userId));
    });
    return c.json({ ok: true });
  })
  .put('/time-zone', zValidator('json', reportTimeZoneSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { timeZone, changed } = c.req.valid('json');
    const stored = await db.transaction(async (tx) => {
      const settings = await lockSettings(tx, userId);
      if (settings.timeZone && (!changed || settings.timeZone === timeZone))
        return settings.timeZone;
      await changeZone(tx, userId, timeZone);
      return timeZone;
    });
    return c.json({ timeZone: stored });
  })
  .get('/alarms', async (c) => {
    const rows = await activeReminders(
      db,
      and(eq(reminders.userId, c.get('user')!.id), isNotNull(reminders.fireAt)),
    );
    return c.json({
      alarms: rows.flatMap(({ reminder, title }) => reminderAlarm(reminder, title) ?? []),
    } satisfies ReminderAlarms);
  })
  .put('/:taskId/snooze', taskParam, zValidator('json', notificationSnoozeSchema), async (c) => {
    const { taskId } = c.req.valid('param');
    const until = new Date(c.req.valid('json').until);
    const userId = c.get('user')!.id;
    const result = await db.transaction(async (tx) => {
      if (!(await memberTask(tx, userId, taskId))) return { txid: null };
      const key = personalReminder(userId, taskId);
      const [current] = await tx.select().from(reminders).where(key).for('update');
      // A late delivery cannot recreate a cleared reminder, replay a spent snooze or pull a
      // later one (from another device) earlier.
      if (
        !current ||
        until <= new Date() ||
        (current.snoozedUntil?.getTime() ?? 0) >= until.getTime()
      )
        return { txid: null };
      await tx.update(reminders).set({ snoozedUntil: until, fireAt: until }).where(key);
      return { txid: await currentTxid(tx) };
    });
    return c.json(result);
  })
  .put('/:taskId', taskParam, zValidator('json', saveReminderSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { taskId } = c.req.valid('param');
    const body = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const task = await memberTask(tx, userId, taskId);
      if (!task) return 'not-found';
      const settings = await lockSettings(tx, userId);
      const [existing] = await tx
        .select({ ...getTableColumns(reminders), writer: lastWriter(reminders) })
        .from(reminders)
        .where(personalReminder(userId, taskId))
        .for('update');
      const now = new Date();
      const sameSchedule =
        existing &&
        existing.startsAt === body.startsAt &&
        existing.timeZone === body.timeZone &&
        isDeepStrictEqual(existing.recurrence, body.recurrence);
      const snoozedUntil = body.snoozedUntil && body.snoozedUntil > now ? body.snoozedUntil : null;
      // Replay after a ring (including a spent snooze) must keep the advanced schedule.
      if (
        sameSchedule &&
        (existing.snoozedUntil?.getTime() === body.snoozedUntil?.getTime() ||
          (!existing.snoozedUntil && !snoozedUntil))
      ) {
        // A snooze that is over may never have been set here, and then no transaction has it.
        const isSet = existing.snoozedUntil?.getTime() === body.snoozedUntil?.getTime();
        // `changeZone` may have written a floating reminder last. It changes only `fireAt`, which
        // does not sync, so it never streams. It writes the settings along with it.
        const { timeZone, writer } = existing;
        const rezoned = !timeZone && settings.timeZone !== null && settings.writer >= writer;
        return { txid: null, ...(isSet && !rezoned && { appliedTxid: writer }) };
      }
      const zone = reminderZone(body, settings.timeZone);
      const timing = {
        nextAt: sameSchedule ? existing.nextAt : firstPending(body, zone, now),
        snoozedUntil,
      };
      const values = {
        ...body,
        ...timing,
        fireAt: reminderFireTime(timing, zone),
        // A new schedule has not rung, so there is nothing to snooze until it does.
        ...(sameSchedule ? {} : { lastFiredAt: null }),
      };
      await tx
        .insert(reminders)
        .values({ ...values, taskId, userId, workspaceId: task.workspaceId })
        .onConflictDoUpdate({ target: [reminders.userId, reminders.taskId], set: values });
      return { txid: await currentTxid(tx) };
    });
    return result === 'not-found' ? c.json({ error: 'Task not found' }, 404) : c.json(result);
  })
  .delete('/:taskId', taskParam, async (c) => {
    const userId = c.get('user')!.id;
    const { taskId } = c.req.valid('param');
    const result = await db.transaction(async (tx) => {
      if (!(await memberTask(tx, userId, taskId))) return 'not-found';
      const deleted = await tx
        .delete(reminders)
        .where(personalReminder(userId, taskId))
        .returning({ taskId: reminders.taskId });
      return { txid: deleted.length ? await currentTxid(tx) : null };
    });
    return result === 'not-found' ? c.json({ error: 'Task not found' }, 404) : c.json(result);
  });

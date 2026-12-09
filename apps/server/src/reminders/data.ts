import { and, eq, isNull, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db, Transaction } from '../db/client';
import { projects, reminders, tasks } from '../db/schema';

export const personalReminder = (userId: string, taskId: string) =>
  and(eq(reminders.userId, userId), eq(reminders.taskId, taskId));

const parent = alias(tasks, 'reminder_parent');

/** Alarms and the scheduler use the same effective trash and membership rules. The
 * reminder's workspace/user FK enforces membership, including on leaving a workspace. */
export function activeReminders(db: Db | Transaction, filter: SQL | undefined) {
  return db
    .select({ reminder: reminders, title: tasks.title })
    .from(reminders)
    .innerJoin(
      tasks,
      and(eq(tasks.id, reminders.taskId), eq(tasks.workspaceId, reminders.workspaceId)),
    )
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(parent, eq(parent.id, tasks.parentId))
    .where(
      and(filter, isNull(tasks.deletedAt), isNull(projects.deletedAt), isNull(parent.deletedAt)),
    );
}

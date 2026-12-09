import { and, eq, isNull, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Db, Transaction } from '../db/client';
import { projects, reminders, tasks } from '../db/schema';

export const personalReminder = (userId: string, taskId: string) =>
  and(eq(reminders.userId, userId), eq(reminders.taskId, taskId));

const parent = alias(tasks, 'reminder_parent');

/** Alarms and the scheduler use the same effective trash and membership rules. The
 * reminder's workspace/user FK enforces membership, including on leaving a workspace. */
export function activeReminders(db: Db | Transaction, filter: SQL | undefined) {
  return (
    db
      .select({ reminder: reminders, title: tasks.title })
      .from(reminders)
      .innerJoin(
        tasks,
        and(eq(tasks.id, reminders.taskId), eq(tasks.workspaceId, reminders.workspaceId)),
      )
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      // Root tasks are their own effective parent. An inner join lets a claim lock
      // every row whose trash state determines whether it may ring.
      .innerJoin(parent, eq(parent.id, sql`coalesce(${tasks.parentId}, ${tasks.id})`))
      .where(
        and(filter, isNull(tasks.deletedAt), isNull(projects.deletedAt), isNull(parent.deletedAt)),
      )
  );
}

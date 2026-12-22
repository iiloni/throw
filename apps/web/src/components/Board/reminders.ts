import type { Reminder } from '@throw/shared';
import { createContext, useContext } from 'react';

/**
 * The signed-in user's reminders by task (ADR 0021), as the real boards supply them from the
 * synced reminders. The prototype has none, so its cards show no mark.
 */
export const TaskRemindersContext = createContext<ReadonlyMap<string, Reminder> | null>(null);

export function useTaskReminderMark(taskId: string): Reminder | null {
  return useContext(TaskRemindersContext)?.get(taskId) ?? null;
}

import { type ActivityChange, isClosedCategory, type StatusCategory } from '@throw/shared';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { Transaction } from '../db/client';
import { statuses, taskActivity, tasks } from '../db/schema';
import { notifyTask } from '../notifications/write';
import { enqueueWebhooks } from '../webhooks/enqueue';
import type { WriteActor } from './writeActor';

/** A subtask as its parent counts it: whether it is work still open under that parent. */
type Subtask = {
  parentId: string | null;
  trashed: boolean;
  category: StatusCategory;
};

/**
 * The parent a write took open work away from: an open subtask was closed, trashed, purged
 * (`after` is null) or moved out of it. Only that can complete a parent, so one a person
 * reopened stays open while its finished subtasks are moved, trashed or purged.
 */
export function parentLosingOpenSubtask(before: Subtask, after: Subtask | null) {
  const openUnder = (task: Subtask | null) =>
    task && !task.trashed && !isClosedCategory(task.category) ? task.parentId : null;
  const parentId = openUnder(before);
  return parentId !== null && openUnder(after) !== parentId ? parentId : null;
}

export type ParentCompletion = {
  task: { id: string; projectId: string; workspaceId: string; number: number };
  item: ActivityChange;
  statusTo: { id: string; name: string; category: StatusCategory };
};

/**
 * Moves an open parent to its project's default done status once no open subtask is left and
 * at least one is done. Cancelled subtasks count as finished, trashed ones do not count at all.
 * Null when the parent stays as it is.
 *
 * Call it after the subtask's own write, with the parent's row already held: writers that can
 * take open work from a parent hold it with the subtask in id order (`lockTasksInOrder`), so
 * two siblings finishing together take turns here and the second sees the first. The row and
 * status locks come before the write's webhooks are queued, which take a workspace-wide lock;
 * the completion is recorded after the subtask's own entry.
 */
export async function completeParent(
  tx: Transaction,
  subtask: { projectId: string; workspaceId: string },
  parentId: string,
): Promise<ParentCompletion | null> {
  const inProject = and(
    eq(tasks.projectId, subtask.projectId),
    eq(tasks.workspaceId, subtask.workspaceId),
  );
  const [parent] = await tx
    .select({
      id: tasks.id,
      projectId: tasks.projectId,
      workspaceId: tasks.workspaceId,
      number: tasks.number,
      statusId: tasks.statusId,
    })
    .from(tasks)
    .where(and(eq(tasks.id, parentId), inProject, isNull(tasks.deletedAt)))
    .for('no key update');
  if (!parent) return null;
  const projectStatuses = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(eq(statuses.projectId, parent.projectId));
  const statusById = new Map(projectStatuses.map((status) => [status.id, status]));
  const from = statusById.get(parent.statusId);
  if (!from || isClosedCategory(from.category)) return null;

  const subtasks = await tx
    .select({ category: statuses.category })
    .from(tasks)
    .innerJoin(statuses, eq(statuses.id, tasks.statusId))
    .where(and(eq(tasks.parentId, parentId), inProject, isNull(tasks.deletedAt)));
  if (
    !subtasks.every(({ category }) => isClosedCategory(category)) ||
    !subtasks.some(({ category }) => category === 'done')
  )
    return null;

  // Held so it cannot be deleted before this commits, as an update holds its status.
  const [to] = await tx
    .select({ id: statuses.id, name: statuses.name, category: statuses.category })
    .from(statuses)
    .where(and(eq(statuses.projectId, parent.projectId), eq(statuses.category, 'done')))
    .orderBy(desc(statuses.isDefault), sql`${statuses.position} COLLATE "C"`, statuses.id)
    .limit(1)
    .for('key share');
  if (!to) return null;
  // A closed lane sorts by closing time, so the position stays.
  await tx
    .update(tasks)
    .set({ statusId: to.id, closedAt: sql`now()` })
    .where(eq(tasks.id, parent.id));
  const { statusId: _status, ...task } = parent;
  return {
    task,
    item: {
      field: 'statusId',
      previous: from.id,
      requested: to.id,
      previousName: from.name,
      requestedName: to.name,
      applied: true,
    },
    statusTo: to,
  };
}

/** The parent's own history entry and webhook, by whoever finished its last subtask. */
export async function recordParentCompletion(
  tx: Transaction,
  actor: WriteActor,
  { task, item, statusTo }: ParentCompletion,
) {
  await tx.insert(taskActivity).values({
    id: uuidv7(),
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    taskId: task.id,
    userId: actor.userId,
    viaTokenName: actor.viaTokenName,
    viaTokenId: actor.tokenId,
    viaAgentId: actor.viaAgentId,
    kind: 'updated',
    changes: [item],
    createdAt: sql`clock_timestamp()`,
  });
  await enqueueWebhooks(tx, actor, {
    event: 'task.updated',
    entityType: 'task',
    kind: 'updated',
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    taskId: task.id,
    taskNumber: task.number,
    changedFields: [item.field],
    statusTo,
    values: [item],
  });
  await notifyTask(tx, actor, task.id, { kind: 'status', status: statusTo });
}

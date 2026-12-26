import {
  closedAtAfter,
  comparePositions,
  compareTasks,
  DEFAULT_PRIORITY,
  type Description,
  descriptionSchema,
  isTaskTrashed,
  type Priority,
  positionBetween,
  prioritySchema,
  type Size,
  type Status,
  sizeSchema,
  type Task,
  taskSchema,
  taskTitleSchema,
} from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import {
  commentsCollection,
  projectsCollection,
  statusesCollection,
  tasksCollection,
  taskTagsCollection,
  write,
} from './collections';
import { trashRoots } from './projectSettings';
import { deleteProjectRows, deleteTaskRows } from './projects';
import { defaultStatus } from './statuses';
import { requireTag } from './tags';
import { descriptionText } from './taskSearch';

// Server times (`closedAt`, `deletedAt`, `createdAt`) get a placeholder from the device's
// clock here, so a change shows at once; the synced row brings the server's.
const now = () => new Date().toISOString();

/** The current optimistic row, including changes that arrived after a component rendered. */
export function getTask(id: string) {
  return tasksCollection.get(id);
}

/**
 * A position at the top of a priority in a status column: where a new task or a task sent to
 * a status lands. Trashed tasks are left out.
 */
export function positionAtTop(tasks: Iterable<Task>, statusId: string, priority: Priority): string {
  let first: Task | undefined;
  for (const task of tasks) {
    if (
      task.statusId === statusId &&
      task.priority === priority &&
      task.parentId === null &&
      task.deletedAt === null &&
      (!first || compareTasks(task, first) < 0)
    )
      first = task;
  }
  return positionBetween(null, first?.position ?? null);
}

/** A position after a parent's last subtask. */
export function positionAfterSubtasks(tasks: Iterable<Task>, parentId: string): string {
  let last: string | null = null;
  for (const task of tasks)
    if (task.parentId === parentId && (last === null || comparePositions(task.position, last) > 0))
      last = task.position;
  return positionBetween(last, null);
}

function requireStatus(statusId: string, projectId: string): Status {
  const status = statusesCollection.get(statusId);
  if (!status || status.projectId !== projectId) throw new Error('Status not in this project');
  return status;
}

/** A subtask's parent: a top-level task of the same project, and not the task itself. */
function requireParent(parentId: string, task: Pick<Task, 'id' | 'projectId'>) {
  const parent = tasksCollection.get(parentId);
  if (
    !parent ||
    parent.projectId !== task.projectId ||
    parent.parentId !== null ||
    parent.id === task.id
  )
    throw new Error('A subtask needs a top-level parent in its project');
  for (const other of tasksCollection.values())
    if (other.parentId === task.id) throw new Error('A task with subtasks cannot be a subtask');
  return parent;
}

/**
 * Whether a task can be given a parent at all: subtasks are one level deep, so one with
 * subtasks of its own (in the trash too, as the server counts them) cannot.
 */
export function canHaveParent(task: Pick<Task, 'id'>, tasks: Iterable<Task>) {
  for (const other of tasks) if (other.parentId === task.id) return false;
  return true;
}

/**
 * Whether `parent` can take `task` as a subtask: a top-level task of the same project, out of
 * the trash, and not the task itself or its parent already. `canHaveParent` is the task's side.
 */
export function canAdopt(
  parent: Pick<Task, 'id' | 'projectId' | 'parentId' | 'deletedAt'>,
  task: Pick<Task, 'id' | 'projectId' | 'parentId'>,
) {
  return (
    parent.id !== task.id &&
    parent.id !== task.parentId &&
    parent.projectId === task.projectId &&
    parent.parentId === null &&
    parent.deletedAt === null
  );
}

/** The tasks `task` could be moved under, as `canAdopt` and `canHaveParent` allow. */
export function parentCandidates(task: Task, tasks: readonly Task[]): Task[] {
  if (!canHaveParent(task, tasks)) return [];
  return tasks.filter((other) => canAdopt(other, task));
}

/**
 * Makes a subtask a task of its own, in one write: at the top of its priority in the status it
 * has, or where a drop puts it. Its old parent completes if it was the last open work under it
 * (the server decides).
 */
export function promoteSubtask(
  id: string,
  to: { statusId?: string; priority?: Priority; position?: string } = {},
) {
  const task = tasksCollection.get(id);
  if (!task) throw new Error('Task not found');
  if (task.parentId === null) return;
  updateTask(id, { ...to, parentId: null });
}

/**
 * Moves a task under another of its project, after that task's subtasks: a top-level task
 * becomes a subtask, or a subtask changes parent. It keeps its status and priority.
 */
export function nestTask(id: string, parentId: string) {
  const task = tasksCollection.get(id);
  if (!task) throw new Error('Task not found');
  if (task.parentId === parentId) return;
  const parent = tasksCollection.get(parentId);
  if (!parent || !canAdopt(parent, task) || !canHaveParent(task, tasksCollection.values()))
    throw new Error('A subtask needs a top-level parent in its project');
  updateTask(id, { parentId });
}

export interface NewTask {
  /** Made here when left out. A task made again with the same id stays one task. */
  id?: string;
  title?: string;
  /** The backlog's default status when left out. */
  statusId?: string;
  priority?: Priority;
  size?: Size | null;
  parentId?: string | null;
  /** At the top of its priority, or after its parent's subtasks, when left out. */
  position?: string;
  description?: Description;
  primaryTagId?: string | null;
  secondaryTagIds?: string[];
}

/**
 * Creates a task, offline too. It has no number, and so no identifier, until it syncs
 * (ADR 0007). Returns its id.
 */
export function createTask(projectId: string, fields: NewTask = {}) {
  return insertTask(projectId, fields).id;
}

/** `createTask`, for a caller that waits until the task is stored. */
export function insertTask(projectId: string, fields: NewTask = {}) {
  const project = projectsCollection.get(projectId);
  if (!project) throw new Error('Project not found');
  const status = fields.statusId
    ? requireStatus(fields.statusId, projectId)
    : defaultStatus([...statusesCollection.values()], projectId);
  if (!status) throw new Error('The project has no backlog status');
  const id = fields.id ?? uuidv7();
  const parentId = fields.parentId ?? null;
  if (parentId !== null) requireParent(parentId, { id, projectId });
  const priority = prioritySchema.parse(fields.priority ?? DEFAULT_PRIORITY);
  const description = descriptionSchema.parse(fields.description ?? null);
  const primaryTagId = fields.primaryTagId ?? null;
  if (primaryTagId) requireTag(primaryTagId, projectId);
  const secondaryTagIds = [...new Set(fields.secondaryTagIds ?? [])];
  for (const tagId of secondaryTagIds) requireTag(tagId, projectId);
  const created = now();
  const task = taskSchema.parse({
    id,
    workspaceId: project.workspaceId,
    projectId,
    number: null,
    primaryTagId,
    title: fields.title ?? '',
    description,
    descriptionVersion: description === null ? null : uuidv7(),
    statusId: status.id,
    priority,
    size: sizeSchema.nullable().parse(fields.size ?? null),
    position:
      fields.position ??
      (parentId === null
        ? positionAtTop(tasksCollection.values(), status.id, priority)
        : positionAfterSubtasks(tasksCollection.values(), parentId)),
    parentId,
    closedAt: closedAtAfter(null, null, status.category, created),
    deletedAt: null,
    createdAt: created,
  } satisfies Task);
  const transaction = write(() => {
    tasksCollection.insert(task);
    for (const tagId of secondaryTagIds)
      taskTagsCollection.insert({ taskId: id, tagId, projectId, workspaceId: project.workspaceId });
  });
  return { id, transaction };
}

export interface TaskEdit {
  primaryTagId?: string | null;
  title?: string;
  priority?: Priority;
  size?: Size | null;
  statusId?: string;
  /** Null makes a subtask a top-level task. */
  parentId?: string | null;
  position?: string;
}

/**
 * The changes an edit makes to a task, with the placeholders the server will replace:
 * `closedAt` follows the status's category. A task that gains or loses a parent goes to the
 * end of its new parent's subtasks or the top of its priority, unless a position is given.
 */
export function taskEditChanges(
  task: Task,
  edit: TaskEdit,
  statuses: { get(id: string): Status | undefined },
  tasks: Iterable<Task>,
  time = now(),
): Partial<Task> {
  const changes: Partial<Task> = {};
  if (edit.primaryTagId !== undefined) changes.primaryTagId = edit.primaryTagId;
  if (edit.title !== undefined) changes.title = taskTitleSchema.parse(edit.title);
  if (edit.priority !== undefined) changes.priority = prioritySchema.parse(edit.priority);
  if (edit.size !== undefined) changes.size = sizeSchema.nullable().parse(edit.size);
  if (edit.statusId !== undefined && edit.statusId !== task.statusId) {
    const from = statuses.get(task.statusId);
    const to = statuses.get(edit.statusId);
    if (!to || to.projectId !== task.projectId) throw new Error('Status not in this project');
    changes.statusId = to.id;
    changes.closedAt = closedAtAfter(task.closedAt, from?.category ?? null, to.category, time);
  }
  if (edit.parentId !== undefined && edit.parentId !== task.parentId) {
    changes.parentId = edit.parentId;
    if (edit.position === undefined)
      changes.position =
        edit.parentId === null
          ? positionAtTop(
              tasks,
              changes.statusId ?? task.statusId,
              changes.priority ?? task.priority,
            )
          : positionAfterSubtasks(tasks, edit.parentId);
  }
  if (edit.position !== undefined) changes.position = edit.position;
  return changes;
}

/**
 * Changes a task's fields. Each changed field is sent with the value this device held, and
 * the server leaves a field another device changed first (ADR 0005).
 */
export function updateTask(id: string, edit: TaskEdit) {
  const task = tasksCollection.get(id);
  if (!task) throw new Error('Task not found');
  if (edit.parentId) requireParent(edit.parentId, task);
  if (edit.primaryTagId) requireTag(edit.primaryTagId, task.projectId);
  const changes = taskEditChanges(task, edit, statusesCollection, tasksCollection.values());
  if (Object.keys(changes).length === 0) return;
  write(() => tasksCollection.update(id, (draft) => Object.assign(draft, changes)));
}

/**
 * Tasks to change together, with subtasks after the others. The server completes an open parent
 * when its last open subtask finishes, which would leave a later write of that parent stale.
 */
export function parentsFirst(ids: readonly string[]) {
  const isSubtask = (id: string) => Boolean(tasksCollection.get(id)?.parentId);
  return [...ids.filter((id) => !isSubtask(id)), ...ids.filter(isSubtask)];
}

/**
 * Applies one edit to several tasks, as a selection on the board does. Each task is its own
 * write, so one that went meanwhile (purged on another device) leaves the others changed.
 * Returns the ids that were changed or already held the values.
 */
export function updateTasks(ids: readonly string[], edit: TaskEdit) {
  return ids.filter((id) => attempt(() => updateTask(id, edit)));
}

function attempt(change: () => void) {
  try {
    change();
    return true;
  } catch {
    return false;
  }
}

/**
 * Places a task: a drop on the board sets its status, priority and position in one write
 * (ADR 0008). The position applies only if the task is still in that status and priority.
 */
export function moveTask(
  id: string,
  place: { statusId: string; priority: Priority; position: string },
) {
  updateTask(id, place);
}

/**
 * Sends a task to a status at the top of its priority, as a drop on a status target does. A
 * subtask keeps its place among its parent's subtasks.
 */
export function sendTask(id: string, statusId: string) {
  const task = tasksCollection.get(id);
  if (!task) throw new Error('Task not found');
  updateTask(
    id,
    task.parentId === null
      ? { statusId, position: positionAtTop(tasksCollection.values(), statusId, task.priority) }
      : { statusId },
  );
}

/**
 * Saves a description under a new version. The server compares versions, so a save made on
 * an older version than the server's is kept in the log instead of applied (ADR 0005).
 */
export function saveDescription(id: string, document: Description, baseVersion: string | null) {
  const valid = descriptionSchema.parse(document);
  const task = tasksCollection.get(id);
  if (!task) throw new Error('Task not found');
  // Never attach a draft to a version it was not written against.
  if (task.descriptionVersion !== baseVersion) return null;
  const version = uuidv7();
  const transaction = write(() =>
    tasksCollection.update(id, (task) => {
      task.description = valid;
      task.descriptionVersion = version;
    }),
  );
  return { version, transaction };
}

/**
 * Sends a task to the trash. Its subtasks count as trashed with it, without being written to.
 */
export function trashTask(id: string) {
  write(() =>
    tasksCollection.update(id, (task) => {
      task.deletedAt = now();
    }),
  );
}

/** Restores a task. A subtask trashed on its own stays in the trash. */
export function restoreTask(id: string) {
  write(() =>
    tasksCollection.update(id, (task) => {
      task.deletedAt = null;
    }),
  );
}

/**
 * Sends several tasks to the trash, each in its own write. Returns the ids it trashed, leaving
 * out any already there or gone, so an undo restores exactly those.
 */
export function trashTasks(ids: readonly string[]) {
  return parentsFirst(ids).filter((id) => {
    const task = tasksCollection.get(id);
    return task !== undefined && task.deletedAt === null && attempt(() => trashTask(id));
  });
}

/** Restores tasks trashed together, skipping any purged or restored meanwhile. */
export function restoreTasks(ids: readonly string[]) {
  return ids.filter((id) => {
    const task = tasksCollection.get(id);
    return task !== undefined && task.deletedAt !== null && attempt(() => restoreTask(id));
  });
}

/** Whether a task counts as trashed: it, its parent or its project is in the trash. */
export function taskInTrash(task: Task) {
  const parent = task.parentId === null ? null : tasksCollection.get(task.parentId);
  return isTaskTrashed(task, parent, projectsCollection.get(task.projectId));
}

/** Deletes a trashed task for good, with its subtasks. */
export function purgeTask(id: string) {
  const task = tasksCollection.get(id);
  if (!task || !taskInTrash(task)) return;
  write(() => deleteTaskRows(id));
}

/**
 * Takes back a task just made and left as it was made: untitled, with no description, tags,
 * comments or subtasks, in its default status and priority. It goes through the trash and is
 * purged, so nothing is left to clear up. Returns whether it went.
 */
export function discardUntouchedTask(id: string) {
  const task = tasksCollection.get(id);
  if (
    !task ||
    task.deletedAt !== null ||
    task.title.trim() !== '' ||
    (task.description !== null && descriptionText(task.description).trim() !== '') ||
    task.primaryTagId !== null ||
    task.priority !== DEFAULT_PRIORITY ||
    task.size != null ||
    task.statusId !== defaultStatus([...statusesCollection.values()], task.projectId)?.id
  )
    return false;
  for (const row of taskTagsCollection.values()) if (row.taskId === id) return false;
  for (const comment of commentsCollection.values()) if (comment.taskId === id) return false;
  for (const other of tasksCollection.values()) if (other.parentId === id) return false;
  trashTask(id);
  purgeTask(id);
  return true;
}

/**
 * What the trash of a workspace lists: projects in the trash, and tasks trashed on their own
 * whose project and parent are not. Everything under a listed item goes with it.
 */
export function trashedItems(workspaceId: string) {
  return trashRoots([...projectsCollection.values()], [...tasksCollection.values()], workspaceId);
}

/**
 * Empties a workspace's trash as this device sees it, in one write. The server purges only
 * what is still in the trash when the write arrives, so an item restored on another device in
 * the meantime is kept.
 */
export function emptyTrash(workspaceId: string) {
  const { projects, tasks } = trashedItems(workspaceId);
  if (projects.length === 0 && tasks.length === 0) return;
  write(() => {
    for (const task of tasks) deleteTaskRows(task.id);
    for (const project of projects) deleteProjectRows(project.id);
  });
}

/** Empties only the independent task roots in this project, as this device sees them. */
export function emptyProjectTrash(projectId: string) {
  const project = projectsCollection.get(projectId);
  if (!project || project.deletedAt !== null) return;
  const tasks = trashedItems(project.workspaceId).tasks.filter(
    (task) => task.projectId === projectId,
  );
  if (!tasks.length) return;
  write(() => {
    for (const task of tasks) deleteTaskRows(task.id);
  });
}

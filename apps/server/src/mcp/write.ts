import {
  createTaskRelationSchema,
  createTaskSchema,
  hasCommentText,
  type McpInput,
  type McpOutput,
  positionBetween,
  relationConflictMessage,
  relationFromRole,
  type TaskChanges,
} from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import { db } from '../db/client';
import {
  addCommentReaction,
  findCommentReaction,
  removeCommentReaction,
} from '../lib/commentReactionWrites';
import { createComment } from '../lib/commentWrites';
import type { McpActor } from '../lib/mcpTokens';
import { linkTypedMentions } from '../lib/mentionables';
import {
  createTaskRelation,
  deleteTaskRelation,
  findTaskRelation,
} from '../lib/taskRelationWrites';
import { createTask, updateTask } from '../lib/taskWrites';
import { notFoundMessage } from './grant';
import { markdownToBlocks } from './markdown';
import {
  exposeChanges,
  findFamily,
  findTask,
  isRecorded,
  relationTargetOf,
  requireComment,
  requireProject,
  requireRelationInScope,
  requireTask,
  ToolError,
  taskRelationsOf,
} from './read';

import { writeId } from './writeId';

export async function createTaskTool(
  actor: McpActor,
  input: McpInput<'create_task'>,
): Promise<McpOutput<'create_task'>> {
  const operationId = input.operationId ?? uuidv7();
  const id = writeId(actor, operationId, 'task');
  await requireProject(actor, input.projectId);
  const parent = input.parent ? await requireFamily(actor, input.parent) : undefined;
  const document = input.description === undefined ? null : markdownToBlocks(input.description);
  const result = await createTask(
    actor,
    createTaskSchema.parse({
      id,
      projectId: input.projectId,
      title: input.title,
      position: positionBetween(null, null),
      parentId: parent?.id ?? null,
      description: document?.length ? document : null,
      descriptionVersion: document?.length ? writeId(actor, operationId, 'description') : null,
      statusId: input.statusId,
      priority: input.priority,
      size: input.size,
      primaryTagId: input.primaryTagId,
      secondaryTagIds: input.secondaryTagIds,
    }),
  );
  if (result === 'not-found') throw new ToolError('Project or parent not found.');
  if (result === 'bad-parent')
    throw new ToolError('A subtask needs a top-level parent in its project.');
  if (result === 'taken') throw new ToolError('That operation ID is already in use.');
  const created = await requireFamily(actor, id);
  const notice = parent && closedParentNotice(created, parent);
  return {
    task: { id: created.id, key: created.key },
    operationId,
    changes: exposeChanges(result.changes),
    ...(notice ? { notice } : {}),
  };
}

type Family = NonNullable<Awaited<ReturnType<typeof findFamily>>>;

async function requireFamily(actor: McpActor, reference: string) {
  const task = await findFamily(actor, reference);
  if (!task) throw new ToolError(notFoundMessage(actor, 'Task'));
  return task;
}

const isClosed = (task: Family) => task.category === 'done' || task.category === 'cancelled';

/**
 * Open work under a closed parent does not finish with it, and the board shows it apart from
 * the parent (as a card of its own) so it is not lost in a closed card's subtasks.
 */
function closedParentNotice(task: Family, parent: Family) {
  if (isClosed(task) || !isClosed(parent)) return undefined;
  return `The parent ${parent.key} is already closed (${parent.statusName}). ${task.key} is open, so the board shows it as a card of its own in its status. Reopen ${parent.key}, or choose another parent, if its work is not finished.`;
}

/**
 * Reads a parent change an agent asked for as the app's own (`nestTask`, `promoteSubtask`):
 * references become ids, and a parent the server would refuse is refused here with the reason.
 */
async function parentChangeOf(
  actor: McpActor,
  task: Family,
  { before, after }: { before: string | null; after: string | null },
) {
  const resolve = async (reference: string) => {
    const found = await findFamily(actor, reference);
    if (!found) throw new ToolError(notFoundMessage(actor, `Parent task ${reference}`));
    return found;
  };
  const previous = before === null ? null : (await resolve(before)).id;
  if (after === null) return { change: { before: previous, after: null } };
  const parent = await resolve(after);
  if (parent.id !== task.parentId) {
    if (parent.id === task.id) throw new ToolError('A task cannot be its own parent.');
    if (parent.projectId !== task.projectId)
      throw new ToolError(
        `${parent.key} is in another project. A subtask’s parent must be in its own project.`,
      );
    if (parent.parentId !== null)
      throw new ToolError(
        `${parent.key} is a subtask. Subtasks go one level deep: choose a top-level parent.`,
      );
    if (task.hasSubtasks)
      throw new ToolError(
        `${task.key} has subtasks of its own, so it cannot become a subtask. Move its subtasks first.`,
      );
    if (parent.effectivelyTrashed)
      throw new ToolError(`${parent.key} is in the trash. Restore it or choose another parent.`);
  }
  return { change: { before: previous, after: parent.id }, parent };
}

async function writeUpdate(
  actor: McpActor,
  reference: string,
  operationId: string,
  changes: TaskChanges,
  move?: Parameters<typeof updateTask>[3],
): Promise<McpOutput<'update_task'>> {
  const task = await requireTask(actor, reference);
  const result = await updateTask(
    actor,
    task.id,
    { changeId: writeId(actor, operationId, 'update'), changes },
    move,
  );
  if (result === 'not-found') throw new ToolError('Task not found.');
  if (result === 'taken') throw new ToolError('That operation ID is already in use.');
  return { task, operationId, changes: exposeChanges(result.changes) };
}

export async function updateTaskTool(
  actor: McpActor,
  input: McpInput<'update_task'>,
): Promise<McpOutput<'update_task'>> {
  const { description, parentId, ...changes } = input.changes;
  const operationId = input.operationId ?? uuidv7();
  const family = parentId ? await requireFamily(actor, input.task) : undefined;
  // A retry of a write already applied is answered as it was the first time, whatever has
  // happened to the parents since, so they are only weighed for a new write.
  const retried =
    family && (await isRecorded(actor, family.id, writeId(actor, operationId, 'update')));
  const parentChange =
    family && parentId
      ? retried
        ? { change: parentId, parent: undefined }
        : await parentChangeOf(actor, family, parentId)
      : null;
  const result = await writeUpdate(actor, family?.id ?? input.task, operationId, {
    ...changes,
    ...(parentChange ? { parentId: parentChange.change } : {}),
    ...(description
      ? {
          description: {
            before: description.before,
            after: {
              version: writeId(actor, operationId, 'description'),
              document: description.after === null ? null : markdownToBlocks(description.after),
            },
          },
        }
      : {}),
  });
  const moved = result.changes.some((change) => change.field === 'parentId' && change.applied);
  if (!moved || !parentChange?.parent) return result;
  const notice = closedParentNotice(
    await requireFamily(actor, result.task.id),
    parentChange.parent,
  );
  return notice ? { ...result, notice } : result;
}

export async function moveTaskTool(actor: McpActor, input: McpInput<'move_task'>) {
  const neighbor = input.placement ? await findTask(actor, input.placement.neighbor) : undefined;
  return writeUpdate(
    actor,
    input.task,
    input.operationId ?? uuidv7(),
    {
      ...(input.statusId
        ? { statusId: { before: input.before.statusId, after: input.statusId } }
        : {}),
    },
    {
      before: input.before,
      relative: input.placement
        ? neighbor
          ? { side: input.placement.side, neighborId: neighbor.id }
          : null
        : undefined,
    },
  );
}

export function setTaskTagsTool(actor: McpActor, input: McpInput<'set_task_tags'>) {
  return writeUpdate(actor, input.task, input.operationId ?? uuidv7(), {
    primaryTagId: input.primaryTagId,
    secondaryTags: input.secondaryTags,
  });
}

export async function addCommentTool(
  actor: McpActor,
  input: McpInput<'add_comment'>,
): Promise<McpOutput<'add_comment'>> {
  const task = await requireTask(actor, input.task);
  const operationId = input.operationId ?? uuidv7();
  const commentId = writeId(actor, operationId, 'comment');
  const typed = markdownToBlocks(input.body);
  if (!hasCommentText(typed)) throw new ToolError('Write some text for the comment.');
  // An agent types `@Name`; the comment keeps who that names, as the app's picker does.
  const body = await linkTypedMentions(db, actor.workspaceId, typed);
  const result = await createComment(
    actor,
    { id: commentId, taskId: task.id, body, replyToId: input.replyToId },
    { strictReply: true },
  );
  if (result === 'not-found') throw new ToolError('Task not found.');
  if (result === 'taken') throw new ToolError('That operation ID is already in use.');
  if (result === 'reply-elsewhere' || result === 'reply-not-found')
    throw new ToolError(
      'The comment to reply to is not on this task. Use a comment id from this task’s get_task.',
    );
  return { task, commentId, operationId };
}

async function relationOf(actor: McpActor, task: { id: string }, relationId: string) {
  const { relations } = await taskRelationsOf(actor, task.id);
  const relation = relations.find((row) => row.id === relationId);
  if (!relation) throw new ToolError('Relation not found.');
  return relation;
}

export async function addTaskRelationTool(
  actor: McpActor,
  input: McpInput<'add_task_relation'>,
): Promise<McpOutput<'add_task_relation'>> {
  const operationId = input.operationId ?? uuidv7();
  const [task, other] = await Promise.all([
    requireTask(actor, input.task),
    requireTask(actor, input.other),
  ]);
  if (task.id === other.id) throw new ToolError(relationConflictMessage.self);
  const id = writeId(actor, operationId, 'relation');
  const result = await createTaskRelation(
    actor,
    createTaskRelationSchema.parse({ id, ...relationFromRole(task.id, input.relation, other.id) }),
  );
  if (result === 'not-found') throw new ToolError('Task not found.');
  if (result === 'other-workspace') throw new ToolError('Related tasks must share a workspace.');
  if (result === 'taken') throw new ToolError('That operation ID is already in use.');
  if (result === 'reverse')
    throw new ToolError(
      `${relationConflictMessage.reverse}. Remove it first if this direction is the right one.`,
    );
  const relation =
    'removed' in result && result.removed
      ? {
          id: result.relation.id,
          relation: input.relation,
          task: await relationTargetOf(actor, other.id),
        }
      : await relationOf(actor, task, result.relation.id);
  return {
    operationId,
    outcome: result.relation.id === id ? 'added' : 'existing',
    relation,
  };
}

export async function removeTaskRelationTool(
  actor: McpActor,
  input: McpInput<'remove_task_relation'>,
): Promise<McpOutput<'remove_task_relation'>> {
  const operationId = input.operationId ?? uuidv7();
  let relationId = input.relationId ?? null;
  if (relationId) await requireRelationInScope(actor, relationId);
  else {
    const [task, other] = await Promise.all([
      requireTask(actor, input.task!),
      requireTask(actor, input.other!),
    ]);
    relationId = await findTaskRelation(
      actor,
      relationFromRole(task.id, input.relation!, other.id),
    );
  }
  const txid = relationId ? await deleteTaskRelation(actor, relationId) : null;
  return { operationId, outcome: txid === null ? 'absent' : 'removed', relationId };
}

export async function addCommentReactionTool(
  actor: McpActor,
  input: McpInput<'add_comment_reaction'>,
): Promise<McpOutput<'add_comment_reaction'>> {
  const operationId = input.operationId ?? uuidv7();
  const id = writeId(actor, operationId, 'reaction');
  await requireComment(actor, input.commentId);
  const result = await addCommentReaction(actor, {
    id,
    commentId: input.commentId,
    emoji: input.emoji,
  });
  if (result === 'not-found') throw new ToolError('Comment not found.');
  if (result === 'taken') throw new ToolError('That operation ID is already in use.');
  return {
    operationId,
    outcome: result.reaction.id === id ? 'added' : 'existing',
    reactionId: result.reaction.id,
    emoji: result.reaction.emoji,
  };
}

export async function removeCommentReactionTool(
  actor: McpActor,
  input: McpInput<'remove_comment_reaction'>,
): Promise<McpOutput<'remove_comment_reaction'>> {
  const operationId = input.operationId ?? uuidv7();
  await requireComment(actor, input.commentId);
  const reactionId = await findCommentReaction(actor, input.commentId, input.emoji);
  const txid = reactionId ? await removeCommentReaction(actor, reactionId) : null;
  return {
    operationId,
    outcome: typeof txid === 'number' ? 'removed' : 'absent',
    reactionId,
  };
}

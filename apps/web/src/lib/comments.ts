import { type CommentBody, commentBodySchema, reactionEmojiSchema } from '@throw/shared';
import { uuidv7 } from 'uuidv7';
import {
  commentReactionsCollection,
  commentsCollection,
  signedInUserId,
  tasksCollection,
  write,
} from './collections';

/** A JSON value with its object keys sorted, so equal documents serialize alike. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]),
    );
  return value;
}

// A synced body comes back from `jsonb` with its keys reordered; the server compares
// structurally, so the device must too, or it shows an edit the server will not record.
const sameBody = (a: CommentBody, b: CommentBody) =>
  JSON.stringify(sortedKeys(a)) === JSON.stringify(sortedKeys(b));

function requireOwnComment(id: string) {
  const comment = commentsCollection.get(id);
  if (!comment) throw new Error('Comment not found');
  if (comment.userId === null || comment.userId !== signedInUserId)
    throw new Error('Only the author can change a comment');
  return comment;
}

/**
 * Writes a comment on a task, offline too, as a reply to `replyToId` (another comment on the
 * same task) if given. It has no time until the server receives it, and the timeline shows it
 * last until then. Returns its id.
 */
export function addComment(taskId: string, body: CommentBody, replyToId: string | null = null) {
  const task = tasksCollection.get(taskId);
  if (!task) throw new Error('Task not found');
  const valid = commentBodySchema.parse(body);
  // One deleted while the reply was written leaves a plain comment, as the server would.
  const target = replyToId ? commentsCollection.get(replyToId) : undefined;
  if (target && target.taskId !== taskId) throw new Error('A reply must be on the same task');
  const id = uuidv7();
  write(() =>
    commentsCollection.insert({
      id,
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      taskId,
      // The author the server will set.
      userId: signedInUserId,
      replyToId: target ? target.id : null,
      body: valid,
      createdAt: null,
      editedAt: null,
    }),
  );
  return id;
}

/** Replaces a comment's body. Edits apply in the order they reach the server. */
export function editComment(id: string, body: CommentBody) {
  const comment = requireOwnComment(id);
  const valid = commentBodySchema.parse(body);
  if (sameBody(comment.body, valid)) return;
  write(() =>
    commentsCollection.update(id, (draft) => {
      draft.body = valid;
      // A placeholder until the server's time arrives.
      draft.editedAt = new Date().toISOString();
    }),
  );
}

export function deleteComment(id: string) {
  requireOwnComment(id);
  write(() => commentsCollection.delete(id));
}

/**
 * Adds the signed-in person's `emoji` to a comment, or takes it off if they have it there,
 * offline too. Reactions through their MCP tokens are the agents' own and stay. Returns
 * whether the emoji is now on.
 */
export function toggleReaction(commentId: string, emoji: string) {
  const comment = commentsCollection.get(commentId);
  if (!comment) throw new Error('Comment not found');
  if (signedInUserId === null) throw new Error('Not signed in');
  const valid = reactionEmojiSchema.parse(emoji);
  const mine = [...commentReactionsCollection.values()].find(
    (reaction) =>
      reaction.commentId === commentId &&
      reaction.emoji === valid &&
      reaction.userId === signedInUserId &&
      reaction.viaTokenName === null,
  );
  if (mine) {
    write(() => commentReactionsCollection.delete(mine.id));
    return false;
  }
  write(() =>
    commentReactionsCollection.insert({
      id: uuidv7(),
      workspaceId: comment.workspaceId,
      projectId: comment.projectId,
      taskId: comment.taskId,
      commentId,
      userId: signedInUserId!,
      viaTokenName: null,
      viaAgentId: null,
      emoji: valid,
      // A placeholder until the server's time arrives, after reactions already there.
      createdAt: new Date().toISOString(),
    }),
  );
  return true;
}

import type { ActivityChange, WebhookPayload } from '@throw/shared';
import { describe, expect, it } from 'vitest';
import { buildPayload, type WebhookChange } from './enqueue';
import {
  changeTypesOf,
  foldTypes,
  inStatuses,
  statusIdsOf,
  type TaskStatuses,
  viewOf,
} from './filters';
import { BLANK_TASK_TITLE, type Folded, fieldValues, foldTask } from './fold';

const workspaceId = '019a0000-0000-7000-8000-00000000000a';
const projectId = '019a0000-0000-7000-8000-00000000000c';
const taskId = '019a0000-0000-7000-8000-00000000000e';
const linkId = '019a0000-0000-7000-8000-000000000030';
const status = (name: string, n: number) => ({
  id: `019a0000-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`,
  name,
  category: 'active' as const,
});
const next = status('Next', 1);
const implementation = status('Implementation', 2);
const review = status('Review', 3);
const merging = status('Merging', 4);
const watched = [next.id, merging.id];
const user = { userId: 'user-1' };

const item = (field: ActivityChange['field'], previous: unknown, requested: unknown, extra = {}) =>
  ({ field, previous, requested, applied: true, ...extra }) as ActivityChange;

const githubLink = item('relations', null, 'open', { relationId: linkId });
const move = (from: { id: string }, to: typeof next) => item('statusId', from.id, to.id);

const update = (items: ActivityChange[], extra: Partial<WebhookChange> = {}): WebhookChange => ({
  event: 'task.updated',
  workspaceId,
  projectId,
  entityType: 'task',
  kind: 'updated',
  taskId,
  taskNumber: 7,
  changedFields: [...new Set(items.map((change) => change.field))],
  values: items,
  ...extra,
});

describe('viewOf', () => {
  it('lists the kinds a change contains', () => {
    const ruleMove = update([githubLink, move(review, merging), item('position', 'a', 'b')], {
      statusTo: merging,
    });
    expect(changeTypesOf(ruleMove, fieldValues(ruleMove.values!))).toEqual(['github', 'moved']);
    expect(changeTypesOf(update([item('title', 'a', 'b')]), undefined)).toEqual(['edited']);
    expect(changeTypesOf({ event: 'comment.created', kind: 'created' }, undefined)).toEqual([
      'comments',
    ]);
    expect(changeTypesOf({ event: 'structure.updated', kind: 'updated' }, undefined)).toEqual([
      'structure',
    ]);
  });

  it('narrows a task update to the kinds a webhook follows', () => {
    const ruleMove = update([githubLink, move(review, merging), item('position', 'a', 'b')], {
      statusTo: merging,
    });
    const values = fieldValues(ruleMove.values!);
    const moves = viewOf(ruleMove, values, ['moved']);
    expect(moves).toMatchObject({
      types: ['moved'],
      changedFields: ['statusId', 'position'],
      statusTo: merging,
    });
    expect(moves?.values?.map((value) => value.key)).toEqual(['statusId', 'position']);

    const links = viewOf(ruleMove, values, ['github']);
    expect(links).toMatchObject({ types: ['github'], changedFields: ['relations'] });
    expect(links).not.toHaveProperty('statusTo');

    // A pull request link alone is nothing a webhook of moves follows.
    const linkOnly = update([githubLink]);
    expect(viewOf(linkOnly, fieldValues(linkOnly.values!), ['moved', 'edited'])).toBeNull();
    // A task relation is an edit, not GitHub's.
    const related = update([item('relations', null, taskId, { relation: 'blocks' })]);
    expect(viewOf(related, fieldValues(related.values!), ['edited'])?.types).toEqual(['edited']);
    expect(viewOf(related, fieldValues(related.values!), ['github'])).toBeNull();
  });

  it('names what is left of a trash or reorder it narrows', () => {
    const trashed = update([item('trashed', false, true), item('position', 'a', 'b')], {
      kind: 'trashed',
    });
    expect(viewOf(trashed, fieldValues(trashed.values!), ['moved'])).toMatchObject({
      kind: 'reordered',
      changedFields: ['position'],
    });
    expect(viewOf(trashed, fieldValues(trashed.values!), ['edited'])?.kind).toBe('trashed');
  });

  it('follows other events by their own kind', () => {
    const purge = { event: 'task.deleted' as const, kind: 'deleted' };
    expect(viewOf(purge, undefined, ['deleted'])?.types).toEqual(['deleted']);
    expect(viewOf(purge, undefined, ['edited'])).toBeNull();
    expect(
      viewOf({ event: 'comment.updated', kind: 'updated' }, undefined, ['comments']),
    ).not.toBeNull();
  });
});

describe('inStatuses', () => {
  it('lets a change through while its task is in a chosen status before or after it', () => {
    expect(inStatuses(null, { from: review.id, to: review.id })).toBe(true);
    expect(inStatuses(watched, null)).toBe(true);
    // Moving in, out, and changing while in.
    expect(inStatuses(watched, { from: implementation.id, to: next.id })).toBe(true);
    expect(inStatuses(watched, { from: next.id, to: implementation.id })).toBe(true);
    expect(inStatuses(watched, { from: merging.id, to: merging.id })).toBe(true);
    // Between statuses it does not follow, or created in one.
    expect(inStatuses(watched, { from: implementation.id, to: review.id })).toBe(false);
    expect(inStatuses(watched, { from: null, to: review.id })).toBe(false);
  });

  it('stores what a change touched', () => {
    expect(statusIdsOf({ from: next.id, to: next.id })).toEqual([next.id]);
    expect(statusIdsOf({ from: null, to: next.id })).toEqual([next.id]);
    expect(statusIdsOf(null)).toBeNull();
  });
});

/** Folds changes as a webhook that follows `filter` statuses and kinds would. */
function foldAll(
  changes: { change: WebhookChange; statuses: TaskStatuses }[],
  scope: { statusIds?: string[]; changeTypes?: ('moved' | 'edited' | 'created')[] } = {},
) {
  let waiting: Folded | undefined;
  for (const { change, statuses } of changes) {
    if (!inStatuses(scope.statusIds, statuses)) continue;
    const values = change.values && fieldValues(change.values);
    const view = viewOf(change, values, scope.changeTypes);
    if (!view) continue;
    const payload: WebhookPayload = {
      ...buildPayload(
        waiting?.payload.deliveryId ?? '019a0000-0000-7000-8000-000000000001',
        change,
        user,
        'THR',
        new Date(),
      ),
      kind: view.kind,
      ...(view.changedFields ? { changedFields: view.changedFields } : {}),
      ...(view.statusTo ? { statusTo: view.statusTo } : {}),
    };
    if (!view.statusTo) delete payload.statusTo;
    waiting = foldTask(waiting, payload, view.values, {
      status: statuses,
      statusIds: scope.statusIds,
    });
  }
  return waiting;
}

const step = (from: typeof next, to: typeof next) => ({
  change: update([move(from, to)], { statusTo: to }),
  statuses: { from: from.id, to: to.id },
});
const edit = (at: typeof next, title: string) => ({
  change: update([item('title', 'Before', title)]),
  statuses: { from: at.id, to: at.id },
});

describe('quiet windows with filters', () => {
  it('sends a move out of a chosen status, and holds one into it and back out', () => {
    const left = foldAll([step(next, implementation)], { statusIds: watched });
    expect(left).toMatchObject({ outcome: 'wait', payload: { statusTo: implementation } });

    // Next is entered and left within the window: nothing it follows changed.
    const passed = foldAll([step(implementation, next), step(next, review)], {
      statusIds: watched,
    });
    expect(passed?.outcome).toBe('hold');
    expect(passed?.taskStatusIds).toEqual([implementation.id, review.id]);

    // Implementation → Review is followed by neither end.
    expect(foldAll([step(implementation, review)], { statusIds: watched })).toBeUndefined();
  });

  it('sends a move that ends in a chosen status, however it got there', () => {
    const arrived = foldAll(
      [
        step(implementation, review),
        step(review, merging),
        step(merging, review),
        step(review, merging),
      ],
      { statusIds: watched },
    );
    // The first move is not followed: the window starts where the first followed one began.
    expect(arrived).toMatchObject({ outcome: 'wait', payload: { statusTo: merging } });
    expect(arrived?.fold?.status).toEqual({ from: review.id, to: merging.id });
  });

  it('nets a move and its undo to nothing', () => {
    const undone = foldAll([step(next, implementation), step(implementation, next)], {
      statusIds: watched,
    });
    expect(undone?.outcome).toBe('hold');
  });

  it('keeps edits made while in a chosen status, not after it left', () => {
    const edited = foldAll([edit(next, 'Renamed')], { statusIds: watched });
    expect(edited).toMatchObject({ outcome: 'wait', payload: { changedFields: ['title'] } });
    // An edit once the task has left the chosen statuses is not followed.
    const after = foldAll([step(next, implementation), edit(implementation, 'Renamed')], {
      statusIds: watched,
    });
    expect(after?.payload.changedFields).toEqual(['statusId']);
  });

  it('nets only the kinds a webhook follows', () => {
    const changes = [
      {
        change: update([move(next, implementation), item('priority', 3, 1)], {
          statusTo: implementation,
        }),
        statuses: { from: next.id, to: implementation.id },
      },
      step(implementation, next),
    ];
    // Moves alone: the priority that stayed changed is not theirs to send.
    const moves = foldAll(changes, { changeTypes: ['moved'] });
    expect(moves?.outcome).toBe('hold');
    expect(moves?.changeTypes).toEqual([]);
    // Every kind: the priority is what is left.
    expect(foldAll(changes)).toMatchObject({
      outcome: 'wait',
      payload: { changedFields: ['priority'] },
    });
  });

  it('announces a new task in a chosen status, and holds one that left it', () => {
    const created = (at: typeof next): { change: WebhookChange; statuses: TaskStatuses } => ({
      change: {
        event: 'task.created',
        workspaceId,
        projectId,
        entityType: 'task',
        kind: 'created',
        taskId,
        taskNumber: 7,
        changedFields: ['title', 'statusId'],
        statusTo: at,
        values: [item('title', null, 'Ship it'), item('statusId', null, at.id)],
      },
      statuses: { from: null, to: at.id },
    });
    expect(foldAll([created(next)], { statusIds: watched })).toMatchObject({
      outcome: 'wait',
      payload: { event: 'task.created' },
      changeTypes: ['created'],
    });
    // Made in Next and moved on before the window ended: a new task in Implementation.
    expect(
      foldAll([created(next), step(next, implementation)], { statusIds: watched })?.outcome,
    ).toBe('hold');
    expect(foldAll([created(review)], { statusIds: watched })).toBeUndefined();
  });

  it('lists what a fold still announces', () => {
    const blank = foldAll([
      {
        change: {
          event: 'task.created',
          workspaceId,
          projectId,
          entityType: 'task',
          kind: 'created',
          taskId,
          taskNumber: 7,
          changedFields: ['title'],
          values: [item('title', null, BLANK_TASK_TITLE)],
        },
        statuses: { from: null, to: next.id },
      },
    ]);
    expect(blank?.outcome).toBe('hold');
    expect(foldTypes('task.deleted', blank!.fold!)).toEqual(['deleted']);
    expect(foldTypes('task.updated', { values: {}, sticky: ['position'] })).toEqual(['moved']);
  });
});

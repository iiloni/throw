import type { PendingMutation, Transaction } from '@tanstack/react-db';
import {
  type Comment,
  type Project,
  STARTER_STATUSES,
  type Status,
  type Tag,
  type Task,
  type TaskTag,
  updateTaskSchema,
} from '@throw/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  changeIdFor,
  taskCreateFromWrite,
  taskCreateRequest,
  taskUpdateRequest,
} from './writeRequests';

// The actions run against real TanStack DB collections, kept in memory, and writes that are
// never sent: as on a device that is offline. Each write's mutations then go through the same
// mapping the outbox uses to build requests.
const fake = vi.hoisted(() => ({ written: [] as Transaction[] }));
vi.mock('./collections', async () => {
  const { createCollection, createTransaction, localOnlyCollectionOptions } = await import(
    '@tanstack/react-db'
  );
  const { taskTagKey } = await import('@throw/shared');
  const collection = <T extends { id: string }>(id: string) =>
    createCollection(localOnlyCollectionOptions<T, string>({ id, getKey: (row) => row.id }));
  return {
    commentsCollection: collection<Comment>('comments'),
    projectsCollection: collection<Project>('projects'),
    statusesCollection: collection<Status>('statuses'),
    tasksCollection: collection<Task>('tasks'),
    tagsCollection: collection<Tag>('tags'),
    taskTagsCollection: createCollection(
      localOnlyCollectionOptions<TaskTag, string>({ id: 'task-tags', getKey: taskTagKey }),
    ),
    write(mutate: () => void) {
      const transaction = createTransaction({ autoCommit: false, mutationFn: async () => {} });
      transaction.mutate(mutate);
      fake.written.push(transaction);
      return transaction;
    },
  };
});

const { commentsCollection, projectsCollection, statusesCollection, tasksCollection } =
  await import('./collections');
const { createProject } = await import('./projects');
const tasks = await import('./tasks');
const tags = await import('./tags');

const KEY = '0199a0a0-0000-7000-8000-00000000000a';

/** The single mutation of the last write. */
function lastMutation() {
  const mutations = fake.written.at(-1)?.mutations ?? [];
  expect(mutations).toHaveLength(1);
  return mutations[0] as unknown as PendingMutation<Task>;
}

function lastUpdateRequest() {
  const mutation = lastMutation();
  expect(mutation.type).toBe('update');
  return taskUpdateRequest(
    mutation.original as Task,
    mutation.modified,
    mutation.changes,
    changeIdFor(KEY, String(mutation.key)),
  );
}

function statusIn(projectId: string, category: Status['category']) {
  return [...statusesCollection.values()].find(
    (status) => status.projectId === projectId && status.category === category,
  )!;
}

let projectId: string;
beforeEach(() => {
  fake.written.length = 0;
  projectId = createProject('0199a0a0-0000-7000-8000-0000000000ff', 'House move');
});

describe('creating a project', () => {
  it('makes one default status per category in the same write, and proposes a key', () => {
    const [write] = fake.written;
    expect(write?.mutations.map((mutation) => mutation.collection.id)).toEqual([
      'projects',
      ...STARTER_STATUSES.map(() => 'statuses'),
    ]);
    expect(projectsCollection.get(projectId)).toMatchObject({ key: null, proposedKey: 'HM' });
  });
});

describe('creating a task offline', () => {
  it('takes the backlog default and default priority, with no number until it syncs', () => {
    const id = tasks.createTask(projectId, { title: 'Pack books' });
    const task = tasksCollection.get(id)!;
    expect(task).toMatchObject({
      number: null,
      priority: 3,
      statusId: statusIn(projectId, 'backlog').id,
      closedAt: null,
      deletedAt: null,
    });
    expect(taskCreateRequest(task)).toEqual({
      id,
      projectId,
      title: 'Pack books',
      description: null,
      descriptionVersion: null,
      statusId: statusIn(projectId, 'backlog').id,
      priority: 3,
      position: task.position,
      parentId: null,
      primaryTagId: null,
      secondaryTagIds: [],
    });
  });

  it('puts a new task at the top of its priority, and a subtask after its siblings', () => {
    const first = tasks.createTask(projectId, { title: 'First' });
    const second = tasks.createTask(projectId, { title: 'Second' });
    expect(tasksCollection.get(second)!.position < tasksCollection.get(first)!.position).toBe(true);
    const a = tasks.createTask(projectId, { title: 'a', parentId: first });
    const b = tasks.createTask(projectId, { title: 'b', parentId: first });
    expect(tasksCollection.get(a)!.position < tasksCollection.get(b)!.position).toBe(true);
    expect(() => tasks.createTask(projectId, { parentId: a })).toThrow(/top-level parent/);
  });

  it('stamps a placeholder close time on a task created closed', () => {
    const id = tasks.createTask(projectId, { statusId: statusIn(projectId, 'done').id });
    expect(tasksCollection.get(id)!.closedAt).toEqual(expect.any(String));
  });
});

describe('editing a task offline', () => {
  it('sends what the device held before each change, so a chain of edits holds together', () => {
    const id = tasks.createTask(projectId, { title: 'A' });
    tasks.updateTask(id, { title: 'B' });
    const first = lastUpdateRequest();
    tasks.updateTask(id, { title: 'C' });
    const second = lastUpdateRequest();
    expect(first?.changes).toEqual({ title: { before: 'A', after: 'B' } });
    expect(second?.changes).toEqual({ title: { before: 'B', after: 'C' } });
    expect(updateTaskSchema.safeParse(second).success).toBe(true);
  });

  it('sends a status change without the close time, which the server stamps', () => {
    const id = tasks.createTask(projectId, { title: 'Pack' });
    const done = statusIn(projectId, 'done');
    tasks.updateTask(id, { statusId: done.id });
    expect(tasksCollection.get(id)!.closedAt).toEqual(expect.any(String));
    expect(lastUpdateRequest()?.changes).toEqual({
      statusId: { before: statusIn(projectId, 'backlog').id, after: done.id },
    });
    tasks.updateTask(id, { statusId: statusIn(projectId, 'active').id });
    expect(tasksCollection.get(id)!.closedAt).toBeNull();
  });

  it('sends a drop with the status, priority and parent its position was computed for', () => {
    const id = tasks.createTask(projectId, { title: 'Drop me' });
    const active = statusIn(projectId, 'active');
    tasks.moveTask(id, { statusId: active.id, priority: 1, position: 'a5' });
    expect(lastUpdateRequest()?.changes).toEqual({
      statusId: { before: statusIn(projectId, 'backlog').id, after: active.id },
      priority: { before: 3, after: 1 },
      position: { after: 'a5', statusId: active.id, priority: 1, parentId: null },
    });
  });

  it('sends a description save with the version it replaces', () => {
    const id = tasks.createTask(projectId, { title: 'Notes' });
    tasks.saveDescription(id, [{ type: 'paragraph' }], null);
    const first = tasksCollection.get(id)!.descriptionVersion;
    tasks.saveDescription(id, [{ type: 'paragraph', content: 'more' }], first);
    const request = lastUpdateRequest();
    expect(request?.changes.description).toEqual({
      before: first,
      after: {
        version: tasksCollection.get(id)!.descriptionVersion,
        document: [{ type: 'paragraph', content: 'more' }],
      },
    });
  });

  it('does not queue a draft against a description that changed while it was edited', () => {
    const id = tasks.createTask(projectId);
    const saved = tasks.saveDescription(id, [{ type: 'paragraph', content: 'New version' }], null)!;
    const count = fake.written.length;
    expect(
      tasks.saveDescription(id, [{ type: 'paragraph', content: 'Stale draft' }], null),
    ).toBeNull();
    expect(fake.written).toHaveLength(count);
    expect(tasksCollection.get(id)?.descriptionVersion).toBe(saved.version);
    expect(tasksCollection.get(id)?.description).toEqual([
      { type: 'paragraph', content: 'New version' },
    ]);
  });

  it('sends the trash state, not the device’s time', () => {
    const id = tasks.createTask(projectId, { title: 'Bin me' });
    tasks.trashTask(id);
    expect(lastUpdateRequest()?.changes).toEqual({ trashed: { before: false, after: true } });
    tasks.restoreTask(id);
    expect(lastUpdateRequest()?.changes).toEqual({ trashed: { before: true, after: false } });
  });

  it('moves a task that becomes a subtask to the end of its new parent', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    tasks.createTask(projectId, { title: 'Existing', parentId: parent });
    const id = tasks.createTask(projectId, { title: 'Child' });
    tasks.updateTask(id, { parentId: parent });
    const request = lastUpdateRequest();
    expect(request?.changes.parentId).toEqual({ before: null, after: parent });
    expect(request?.changes.position).toMatchObject({ parentId: parent });
    expect(() => tasks.updateTask(parent, { parentId: id })).toThrow();
  });
});

describe('re-parenting', () => {
  it('promotes a subtask to the top of its priority in its own status', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const top = tasks.createTask(projectId, { title: 'Already there' });
    const id = tasks.createTask(projectId, { title: 'Child', parentId: parent });
    tasks.promoteSubtask(id);
    const task = tasksCollection.get(id)!;
    expect(task.parentId).toBeNull();
    expect(task.position < tasksCollection.get(top)!.position).toBe(true);
    expect(lastUpdateRequest()?.changes).toEqual({
      parentId: { before: parent, after: null },
      position: {
        after: task.position,
        statusId: task.statusId,
        priority: task.priority,
        parentId: null,
      },
    });
    const count = fake.written.length;
    tasks.promoteSubtask(id);
    expect(fake.written).toHaveLength(count);
  });

  it('nests a task under another, or moves a subtask to another parent, after its siblings', () => {
    const first = tasks.createTask(projectId, { title: 'First' });
    const second = tasks.createTask(projectId, { title: 'Second' });
    const sibling = tasks.createTask(projectId, { title: 'Sibling', parentId: second });
    const id = tasks.createTask(projectId, { title: 'Loose' });
    tasks.nestTask(id, first);
    expect(tasksCollection.get(id)!.parentId).toBe(first);
    tasks.nestTask(id, second);
    expect(lastUpdateRequest()?.changes.parentId).toEqual({ before: first, after: second });
    expect(tasksCollection.get(id)!.position > tasksCollection.get(sibling)!.position).toBe(true);
  });

  it('keeps subtasks one level deep, in their project and out of the trash', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const child = tasks.createTask(projectId, { title: 'Child', parentId: parent });
    const loose = tasks.createTask(projectId, { title: 'Loose' });
    const binned = tasks.createTask(projectId, { title: 'Binned' });
    tasks.trashTask(binned);
    const elsewhere = tasks.createTask(
      createProject('0199a0a0-0000-7000-8000-0000000000fe', 'Elsewhere'),
      { title: 'Elsewhere' },
    );
    const count = fake.written.length;
    expect(() => tasks.nestTask(loose, child)).toThrow();
    expect(() => tasks.nestTask(parent, loose)).toThrow();
    expect(() => tasks.nestTask(loose, loose)).toThrow();
    expect(() => tasks.nestTask(loose, binned)).toThrow();
    expect(() => tasks.nestTask(loose, elsewhere)).toThrow();
    expect(fake.written).toHaveLength(count);

    const all = [...tasksCollection.values()];
    const candidates = (id: string) =>
      tasks.parentCandidates(tasksCollection.get(id)!, all).map((task) => task.id);
    expect(candidates(loose)).toContain(parent);
    expect(candidates(loose)).not.toContain(child);
    expect(candidates(loose)).not.toContain(binned);
    expect(candidates(loose)).not.toContain(elsewhere);
    expect(candidates(loose)).not.toContain(loose);
    // Its own parent is where it already is; a parent cannot go under anything.
    expect(candidates(child)).not.toContain(parent);
    expect(candidates(child)).toContain(loose);
    expect(candidates(parent)).toEqual([]);
    // Other tests list the workspace's trash.
    tasks.purgeTask(binned);
  });
});

describe('sending a task to a status', () => {
  it('puts a task at the top of its priority, and leaves a subtask in its place', () => {
    const active = statusIn(projectId, 'active');
    tasks.createTask(projectId, { title: 'Already there', statusId: active.id });
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const child = tasks.createTask(projectId, { title: 'Child', parentId: parent });
    tasks.sendTask(child, active.id);
    expect(lastUpdateRequest()?.changes).toEqual({
      statusId: { before: statusIn(projectId, 'backlog').id, after: active.id },
    });
    tasks.sendTask(parent, active.id);
    expect(lastUpdateRequest()?.changes.position).toMatchObject({
      statusId: active.id,
      parentId: null,
    });
  });
});

describe('the trash', () => {
  it('lists what was trashed on its own and empties it in one write', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const child = tasks.createTask(projectId, { title: 'Child', parentId: parent });
    const loose = tasks.createTask(projectId, { title: 'Loose' });
    tasks.trashTask(child);
    tasks.trashTask(parent);
    tasks.trashTask(loose);
    const workspaceId = projectsCollection.get(projectId)!.workspaceId;
    expect(
      tasks
        .trashedItems(workspaceId)
        .tasks.map((task) => task.id)
        .sort(),
    ).toEqual([parent, loose].sort());
    expect(tasks.taskInTrash(tasksCollection.get(child)!)).toBe(true);
    tasks.emptyTrash(workspaceId);
    const deleted = fake.written.at(-1)!.mutations.map((mutation) => String(mutation.key));
    expect(deleted.sort()).toEqual([parent, child, loose].sort());
  });
});

describe('discarding a task left as it was made', () => {
  it('trashes and purges it untouched, and keeps it once anything was given to it', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const empty = tasks.createTask(projectId, { parentId: parent });
    fake.written.length = 0;
    expect(tasks.discardUntouchedTask(empty)).toBe(true);
    expect(fake.written.map((write) => write.mutations.map((m) => m.type))).toEqual([
      ['update'],
      ['delete'],
    ]);
    expect(tasksCollection.get(empty)).toBeUndefined();
    const named = tasks.createTask(projectId, { parentId: parent, title: 'Named' });
    const urgent = tasks.createTask(projectId, { parentId: parent, priority: 1 });
    const moved = tasks.createTask(projectId, {
      parentId: parent,
      statusId: statusIn(projectId, 'active').id,
    });
    const commented = tasks.createTask(projectId, { parentId: parent });
    commentsCollection.insert({ id: 'comment', taskId: commented } as Comment);
    for (const id of [named, urgent, moved, commented, parent]) {
      expect(tasks.discardUntouchedTask(id)).toBe(false);
      expect(tasksCollection.get(id)).toBeDefined();
    }
  });
});

describe('project trash', () => {
  it('empties only that project, including descendants, in one write', () => {
    const workspaceId = projectsCollection.get(projectId)!.workspaceId;
    const other = createProject(workspaceId, 'Other');
    const parent = tasks.createTask(projectId);
    const child = tasks.createTask(projectId, { parentId: parent });
    const kept = tasks.createTask(other);
    tasks.trashTask(parent);
    tasks.trashTask(kept);
    tasks.emptyProjectTrash(projectId);
    expect(
      fake.written
        .at(-1)!
        .mutations.map((mutation) => String(mutation.key))
        .sort(),
    ).toEqual([parent, child].sort());
    expect(tasksCollection.get(kept)).toBeDefined();
  });
});

describe('offline tag actions', () => {
  it('creates parents before children and includes initial assignments in the task create', () => {
    const parent = tags.createTag(projectId, { name: 'Product', color: 'teal' });
    const child = tags.createTag(projectId, { name: 'Mobile', parentId: parent });
    expect(() => tags.updateTag(parent, { parentId: child, color: null })).toThrow(/own branch/);
    const taskId = tasks.createTask(projectId, {
      primaryTagId: child,
      secondaryTagIds: [parent, child],
    });
    const mutations = fake.written.at(-1)!.mutations;
    expect(mutations.map((mutation) => mutation.collection.id)).toEqual([
      'tasks',
      'task-tags',
      'task-tags',
    ]);
    expect(taskCreateFromWrite(tasksCollection.get(taskId)!, mutations)).toMatchObject({
      primaryTagId: child,
      secondaryTagIds: [parent, child],
    });
    tags.setPrimaryTag(taskId, parent);
    expect(lastUpdateRequest()?.changes).toEqual({
      primaryTagId: { before: child, after: parent },
    });
  });
  it('cleans only a deleted branch locally and leaves unrelated assignments', async () => {
    const { taskTagsCollection, taskTagKey } = {
      ...(await import('./collections')),
      ...(await import('@throw/shared')),
    };
    const root = tags.createTag(projectId, { name: 'Root' });
    const child = tags.createTag(projectId, { name: 'Child', parentId: root });
    const other = tags.createTag(projectId, { name: 'Other' });
    const taskId = tasks.createTask(projectId, {
      primaryTagId: child,
      secondaryTagIds: [root, other],
    });
    tags.deleteTag(root);
    expect(tasksCollection.get(taskId)?.primaryTagId).toBeNull();
    expect(taskTagsCollection.has(taskTagKey({ taskId, tagId: root }))).toBe(false);
    expect(taskTagsCollection.has(taskTagKey({ taskId, tagId: other }))).toBe(true);
  });
});

describe('editing a selection of tasks', () => {
  it('writes each task on its own and skips one that is gone', () => {
    const a = tasks.createTask(projectId, { title: 'A' });
    const b = tasks.createTask(projectId, { title: 'B', priority: 1 });
    const count = fake.written.length;
    expect(tasks.updateTasks([a, 'missing', b], { priority: 2, size: 3 })).toEqual([a, b]);
    expect(fake.written).toHaveLength(count + 2);
    expect(tasksCollection.get(a)).toMatchObject({ priority: 2, size: 3 });
    expect(tasksCollection.get(b)).toMatchObject({ priority: 2, size: 3 });
  });

  it('trashes only what is not in the trash yet, and restores exactly those', () => {
    const a = tasks.createTask(projectId, { title: 'A' });
    const b = tasks.createTask(projectId, { title: 'B' });
    tasks.trashTask(b);
    const trashed = tasks.trashTasks([a, b, 'missing']);
    expect(trashed).toEqual([a]);
    expect(tasksCollection.get(a)?.deletedAt).toEqual(expect.any(String));
    expect(tasks.restoreTasks(trashed)).toEqual([a]);
    expect(tasksCollection.get(a)?.deletedAt).toBeNull();
    expect(tasksCollection.get(b)?.deletedAt).toEqual(expect.any(String));
  });

  it('writes parents before their subtasks, which could complete them', () => {
    const parent = tasks.createTask(projectId, { title: 'Parent' });
    const child = tasks.createTask(projectId, { title: 'Child', parentId: parent });
    const other = tasks.createTask(projectId, { title: 'Other' });
    expect(tasks.parentsFirst([child, parent, 'missing', other])).toEqual([
      parent,
      'missing',
      other,
      child,
    ]);
    expect(tasks.trashTasks([child, parent])).toEqual([parent, child]);
  });

  it('sets a primary tag on several tasks and toggles a secondary tag on all of them', async () => {
    const { taskTagsCollection } = await import('./collections');
    const { taskTagKey } = await import('@throw/shared');
    const tag = tags.createTag(projectId, { name: 'Fragile', color: 'red' });
    const a = tasks.createTask(projectId, { title: 'A' });
    const b = tasks.createTask(projectId, { title: 'B', secondaryTagIds: [tag] });
    expect(tags.setPrimaryTags([a, b], tag)).toEqual([a, b]);
    expect([a, b].map((id) => tasksCollection.get(id)?.primaryTagId)).toEqual([tag, tag]);
    tags.setSecondaryTags([a, b], tag, true);
    expect(
      [a, b].map((taskId) => taskTagsCollection.has(taskTagKey({ taskId, tagId: tag }))),
    ).toEqual([true, true]);
    tags.setSecondaryTags([a, b], tag, false);
    expect(
      [a, b].map((taskId) => taskTagsCollection.has(taskTagKey({ taskId, tagId: tag }))),
    ).toEqual([false, false]);
    expect(tags.setPrimaryTags([a, b], null)).toEqual([a, b]);
    expect(tasksCollection.get(a)?.primaryTagId).toBeNull();
  });
});

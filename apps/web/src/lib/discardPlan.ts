import type { PendingMutation } from '@tanstack/db';
import {
  relationConflict,
  type Status,
  type Tag,
  type Task,
  type TaskRelation,
  type TaskTag,
  tagWriteIssue,
} from '@throw/shared';
import { canonicalJson } from './canonicalJson';
import { rebaseOn, refusedColumns, setsSchedule } from './rebaseWrite';

/**
 * What goes with a change that the user discards: ADR 0002, "Discarding a blocked change", has the
 * table. The changes after it were made on top of it. This plays them twice over what the server has,
 * once with it and once without. Only what the server would refuse without it, and take with it, goes.
 * So a row that this device does not have yet, or that is gone anyway, changes nothing here.
 */

type Row = Record<string, unknown>;
export type Change = Pick<
  PendingMutation,
  'type' | 'key' | 'globalKey' | 'original' | 'modified' | 'changes' | 'optimistic'
> & { collection: { id: string } };

/** What is left of a change that stays: these take the place of its own. */
type Correction = Pick<Change, 'original' | 'modified' | 'changes' | 'optimistic'>;

export interface DiscardPlan<C> {
  /** The changes that go too. */
  dropped: Set<C>;
  /** Those that stay without what they had of a discarded one, or on top of other values. */
  corrected: Map<C, Correction>;
  /** Of each later write: nothing of it is left, the user gets less than they asked for, or it stays. */
  outcomes: ('gone' | 'less' | 'kept')[];
  /** Whether a row will never be there, though it is now. */
  isLost: (collectionId: string, key: string) => boolean;
}

/** The rows of every collection as the server would have them after some changes. */
class World {
  private readonly copies = new Map<string, Map<string, Row>>();

  constructor(private readonly server: (collectionId: string) => ReadonlyMap<string, object>) {}

  rows(collectionId: string) {
    let rows = this.copies.get(collectionId);
    if (!rows) {
      rows = new Map(this.server(collectionId) as ReadonlyMap<string, Row>);
      this.copies.set(collectionId, rows);
    }
    return rows;
  }

  has = (collectionId: string, key: unknown) => this.rows(collectionId).has(String(key));
  row = <T>(collectionId: string, key: unknown) =>
    this.rows(collectionId).get(String(key)) as T | undefined;
  all = <T>(collectionId: string) => [...this.rows(collectionId).values()] as T[];

  /** A row that this device changed before the server streamed it. */
  seed({ collection, key, original, type }: Change) {
    if (type !== 'insert') this.rows(collection.id).set(String(key), { ...(original as Row) });
  }

  make({ collection, key, type, modified, changes }: Change) {
    const rows = this.rows(collection.id);
    const id = String(key);
    if (type !== 'delete') {
      const before = type === 'update' ? rows.get(id) : undefined;
      rows.set(id, { ...(before ? { ...before, ...changes } : (modified as Row)) });
      return;
    }
    rows.delete(id);
    if (collection.id !== 'tags') return;
    // The server takes a deleted tag off every task.
    for (const [taskId, task] of this.rows('tasks'))
      if (task.primaryTagId === id) this.rows('tasks').set(taskId, { ...task, primaryTagId: null });
    for (const [assignment, { tagId }] of this.rows('task-tags'))
      if (tagId === id) this.rows('task-tags').delete(assignment);
  }
}

const NOTHING: readonly string[] = [];
type Refused = 'all' | readonly string[];

/** What the server would refuse of a change: all of it, or the columns that it can do without. */
function refusedOf(change: Change, world: World): Refused {
  const { collection, type, key } = change;
  const { has, row, all } = world;
  const isInsert = type === 'insert';
  const next = (isInsert ? change.modified : change.changes) as Row;
  // It saves these whole, whether or not it has them.
  if (collection.id === 'reminders') {
    if (!has('tasks', key)) return 'all';
    // A snooze goes out with the whole schedule, which is what was discarded.
    return isInsert || has('reminders', key) || (type === 'update' && setsSchedule(next))
      ? NOTHING
      : 'all';
  }
  if (collection.id === 'comment-reads') return has('tasks', key) ? NOTHING : 'all';
  if (!isInsert && !has(collection.id, key)) return 'all';
  switch (collection.id) {
    case 'projects': {
      if (isInsert) return has('workspaces', next.workspaceId) ? NOTHING : 'all';
      const project = row<Row>('projects', key);
      // Only from the trash is a project deleted for good.
      if (type === 'delete')
        return (change.original as Row).deletedAt && !project?.deletedAt ? 'all' : NOTHING;
      const isTaken = all<Row>('projects').some(
        (other) =>
          other.id !== key &&
          other.workspaceId === project?.workspaceId &&
          other.key === next.key &&
          next.key !== project?.key,
      );
      return isTaken ? ['key'] : NOTHING;
    }
    case 'statuses': {
      if (isInsert) return has('projects', next.projectId) ? NOTHING : 'all';
      if (type === 'update') return NOTHING;
      return row<Status>('statuses', key)?.isDefault ||
        all<Task>('tasks').some(({ statusId }) => statusId === key)
        ? 'all'
        : NOTHING;
    }
    case 'tags':
      return refusedOfTag(change, next, world);
    case 'tasks':
      return refusedOfTask(change, next, world);
    case 'task-tags': {
      const { taskId, tagId } = (type === 'delete' ? change.original : next) as TaskTag;
      return has('tasks', taskId) && (!isInsert || has('tags', tagId)) ? NOTHING : 'all';
    }
    case 'task-relations': {
      if (!isInsert) return NOTHING;
      const relation = next as TaskRelation;
      return has('tasks', relation.sourceTaskId) &&
        has('tasks', relation.targetTaskId) &&
        relationConflict(all('task-relations'), relation) !== 'reverse'
        ? NOTHING
        : 'all';
    }
    case 'comments': {
      if (!isInsert) return NOTHING;
      if (!has('tasks', next.taskId)) return 'all';
      return next.replyToId && !has('comments', next.replyToId) ? ['replyToId'] : NOTHING;
    }
    case 'comment-reactions':
      return !isInsert || has('comments', next.commentId) ? NOTHING : 'all';
    default:
      return NOTHING;
  }
}

function refusedOfTag({ type, key }: Change, next: Row, { has, row, all }: World): Refused {
  if (type === 'delete') return NOTHING;
  const tags = all<Tag>('tags');
  const tag = { ...row<Tag>('tags', key), ...next } as Tag;
  if (type === 'insert' && !has('projects', tag.projectId)) return 'all';
  const cannotNest = tagWriteIssue({ ...tag, color: null, icon: null }, tags) !== null;
  if (type === 'insert' && cannotNest) return 'all';
  // Or it was to move there without a look, which it has again.
  if (cannotNest || (type === 'update' && next.parentId && tagWriteIssue(tag, tags))) {
    // A tag loses its look as it moves under another, and keeps it if it does not.
    const look = ['color', 'icon'].filter((field) => next[field] === null);
    return ['parentId', 'position', ...look];
  }
  return tagWriteIssue(tag, tags) ? ['color', 'icon'] : NOTHING;
}

function refusedOfTask({ type, key }: Change, next: Row, { has, row, all }: World): Refused {
  const task = row<Task>('tasks', key);
  if (type === 'delete') {
    const isTrashed = (each: { deletedAt?: unknown } | undefined) => Boolean(each?.deletedAt);
    // Only what is in the trash is deleted for good, by itself or with its parent or project.
    return isTrashed(task) ||
      isTrashed(row('tasks', task?.parentId)) ||
      isTrashed(row('projects', task?.projectId))
      ? NOTHING
      : 'all';
  }
  const parent = row<Task>('tasks', next.parentId);
  const missing = [
    ...(next.statusId && !has('statuses', next.statusId) ? ['statusId' as const] : []),
    ...(next.primaryTagId && !has('tags', next.primaryTagId) ? ['primaryTagId' as const] : []),
  ];
  if (type === 'insert') {
    if (!has('projects', next.projectId)) return 'all';
    return next.parentId && (!parent || parent.parentId) ? 'all' : missing;
  }
  const isParentRefused =
    next.parentId &&
    next.parentId !== task?.parentId &&
    (!parent ||
      parent.parentId ||
      parent.deletedAt ||
      all<Task>('tasks').some(({ parentId }) => parentId === key));
  return refusedColumns(isParentRefused ? [...missing, 'parentId'] : missing);
}

/**
 * The rows that go with a deleted one on the server. One that a discarded change had taken out of there
 * would go with it now, though the user had meant to keep it.
 */
function takenAlong({ collection, key, type }: Change, world: World) {
  if (type !== 'delete' || (collection.id !== 'tasks' && collection.id !== 'tags')) return [];
  const rows = world.all<{ id: string; parentId: string | null }>(collection.id);
  const found = new Set([String(key)]);
  for (const id of found) for (const row of rows) if (row.parentId === id) found.add(row.id);
  return [...found];
}

/** A new row without the columns that the server cannot take. */
function withoutColumns(change: Change, columns: readonly string[], world: World): Correction {
  const { collection, type, original, optimistic } = change;
  const changes = { ...(change.changes as Row) };
  const modified = { ...(change.modified as Row) };
  const before = type === 'update' ? (world.row<Row>(collection.id, change.key) ?? original) : {};
  for (const column of columns) {
    if (type === 'update') delete changes[column];
    else changes[column] = null;
    modified[column] = (before as Row)[column] ?? null;
  }
  if (type === 'insert' && columns.includes('statusId')) {
    // As the server does with a status that it does not have.
    const status = world
      .all<Status>('statuses')
      .find(
        (each) =>
          each.projectId === modified.projectId && each.category === 'backlog' && each.isDefault,
      );
    changes.statusId = modified.statusId = status?.id ?? (change.modified as Task).statusId;
    changes.closedAt = modified.closedAt = null;
  }
  return { original, modified, changes, optimistic } as Correction;
}

/** The fields that the row has another value in without the discarded change, with those. */
function differences(without: Row, withIt: Row) {
  const fields = new Set([...Object.keys(without), ...Object.keys(withIt)]);
  return Object.fromEntries(
    [...fields]
      .filter((field) => canonicalJson(without[field]) !== canonicalJson(withIt[field]))
      .map((field) => [field, without[field] ?? null]),
  );
}

/** What is read goes by task, though one request can say it of several. */
const READS = ['comment-reads', 'notifications'];

/**
 * Plans what goes with `discarded`, and what becomes of the `later` changes, by write, in the order
 * they were made. `rows` are what the server has, and `carriedBy` the change whose request has the
 * server make another one of the same write too.
 */
export function planDiscard<C extends Change>({
  discarded,
  later,
  rows,
  carriedBy,
}: {
  discarded: readonly C[];
  later: readonly (readonly C[])[];
  rows: (collectionId: string) => ReadonlyMap<string, object>;
  carriedBy: (change: C, write: readonly C[]) => C | undefined;
}): DiscardPlan<C> {
  const withIt = new World(rows);
  const without = new World(rows);
  const corrected = new Map<C, Correction>();
  const dropped = new Set<C>();
  /** The rows that a change in the outbox made or deleted. Any other one is on the server. */
  const madeHere = new Set(
    [...discarded, ...later.flat()]
      .filter(({ type }) => type !== 'update')
      .map(({ globalKey }) => globalKey),
  );
  const seed = (change: C) => {
    const { collection, key } = change;
    if ([withIt, without].some((world) => world.has(collection.id, key))) return;
    for (const world of [withIt, without]) world.seed(change);
  };
  /** What the changes that are gone had replaced in each row, where nothing has changed it again. */
  const replaced = new Map<string, Row>();
  const lose = ({ type, globalKey, original }: Change, columns: readonly string[]) => {
    if (type !== 'update') return;
    const row = replaced.get(globalKey) ?? {};
    // The first of them has what was there before.
    for (const column of columns) if (!(column in row)) row[column] = (original as Row)[column];
    replaced.set(globalKey, row);
  };
  for (const change of discarded) {
    seed(change);
    withIt.make(change);
    lose(change, Object.keys(change.changes));
  }

  /**
   * Makes a change in both. Returns what stays of it, and whether that is less than there was.
   * `isCarriedStill` is only for one that goes with another change's request.
   */
  function make(
    change: C,
    isCarriedStill?: (left: C) => boolean,
  ): { left: C; isLess: boolean } | null {
    const { collection, key, type } = change;
    if (!madeHere.has(change.globalKey)) seed(change);
    const refused = (each: C, world: World): Refused => {
      // The request it goes with was looked at.
      if (isCarriedStill && type === 'delete')
        return world.has(collection.id, key) ? NOTHING : 'all';
      return refusedOf(each, world);
    };
    const had = withIt.row<Row>(collection.id, key);
    const has = without.row<Row>(collection.id, key);
    const before = refused(change, withIt);
    const along = isCarriedStill ? [] : takenAlong(change, withIt);
    withIt.make(change);
    const gone = (each: C) => {
      lose(each, Object.keys(each.changes));
      return null;
    };

    let left = { ...change };
    // The discarded change deleted the row, which is back.
    if (type !== 'insert' && has && !had) left.optimistic = true;
    const differing: Row = type !== 'insert' && has && had ? differences(has, had) : {};
    // Whether a deletion was meant for good goes by what it was made on (`send`).
    if (type === 'delete') delete differing.deletedAt;
    if (Object.keys(differing).length > 0)
      rebaseOn(left, differing, replaced.get(change.globalKey) ?? {});
    // Sent by itself it would be a change that nobody made: a deleted tag need not be taken off a
    // task that never got it.
    if (isCarriedStill && !isCarriedStill(left)) return gone(left);
    const now = refused(left, without);
    let isLess = false;
    if (now === 'all') {
      if (before !== 'all') return gone(left);
    } else if (before !== 'all') {
      const columns = now.filter((column) => !before.includes(column) && hasColumn(left, column));
      if (columns.length > 0) {
        lose(left, columns);
        left = { ...left, ...withoutColumns(left, columns, without) };
      }
      isLess = columns.length > 0;
    }
    if (type === 'update' && Object.keys(left.changes).length === 0) return null;
    if (!isCarriedStill && takenAlong(left, without).some((id) => !along.includes(id))) return null;
    without.make(left);
    for (const field of Object.keys(left.changes)) delete replaced.get(change.globalKey)?.[field];
    return { left, isLess };
  }

  const carrierOf = (change: C, write: readonly C[]) =>
    READS.includes(change.collection.id) ? undefined : carriedBy(change, write);

  /** How many changes one goes through to its request. What takes a tag off goes last: it has several. */
  const stepsOf = (change: C, write: readonly C[]) => {
    let steps = 0;
    for (let next = carrierOf(change, write); next; next = carrierOf(next, write)) steps += 1;
    return steps > 0 && change.collection.id === 'task-tags' ? write.length : steps;
  };

  const outcomes = later.map((write) => {
    const kept = new Map<C, C>();
    let isLess = false;
    const inOrder = write
      .map((change) => ({ change, steps: stepsOf(change, write) }))
      .sort((a, b) => a.steps - b.steps);
    for (const { change, steps } of inOrder) {
      const isCarried = steps > 0;
      const made = make(
        change,
        isCarried ? (left) => carrierOf(left, [...kept.values()]) !== undefined : undefined,
      );
      if (made) kept.set(change, made.left);
      // A row that goes with a deleted one is no loss if it was never there.
      if (made ? made.isLess : !isCarried || change.type === 'insert') isLess = true;
    }
    for (const change of write) {
      const left = kept.get(change);
      if (!left) dropped.add(change);
      else {
        const { original, modified, changes, optimistic } = left;
        const isSame =
          original === change.original &&
          modified === change.modified &&
          changes === change.changes &&
          optimistic === change.optimistic;
        if (!isSame) corrected.set(change, { original, modified, changes, optimistic });
      }
    }
    if (kept.size === 0) return 'gone';
    return isLess ? 'less' : 'kept';
  });
  return {
    dropped,
    corrected,
    outcomes,
    isLost: (id, key) => withIt.has(id, key) && !without.has(id, key),
  };
}

const hasColumn = ({ type, changes, modified }: Change, column: string) =>
  type === 'update' ? column in changes : (modified as Row)[column] != null;

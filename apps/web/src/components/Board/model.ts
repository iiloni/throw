import {
  type Color,
  comparePositions,
  compareTasks as compareTaskRows,
  positionBetween,
  type Size,
  type TagIconName,
  taskIdentifier,
} from '@throw/shared';

export { DEFAULT_PRIORITY, DEFAULT_PRIORITY_NAMES, PRIORITIES, type Priority } from '@throw/shared';

import { DEFAULT_PRIORITY_NAMES, PRIORITIES, type Priority } from '@throw/shared';
import type { BoardReleases } from '@/lib/githubReleases';

/**
 * Presentation data shared by the synced board and the development prototype. Ranks and
 * ordering follow the shared task model; timestamps are milliseconds for motion and grouping.
 */

export type Category = 'backlog' | 'active' | 'done' | 'cancelled';
export const CATEGORIES: Category[] = ['backlog', 'active', 'done', 'cancelled'];

export const CATEGORY_NAMES: Record<Category, string> = {
  backlog: 'Backlog',
  active: 'Active',
  done: 'Done',
  cancelled: 'Cancelled',
};

export type Status = {
  id: string;
  name: string;
  category: Category;
  color?: Color | null;
  isDefault: boolean;
};

export type Tag = {
  id: string;
  name: string;
  parentId: string | null;
  /** Set on root tags; children show their root's color. */
  color?: Color;
  /** Set on root tags; children show their root's icon. */
  icon?: TagIconName | null;
};

export type Task = {
  id: string;
  number: number | null;
  title: string;
  statusId: string;
  priority: Priority;
  size: Size | null;
  position: string;
  primaryTagId: string | null;
  /** The synced adapter resolves this through the shared tag helper, including partial sync. */
  primaryTagColor?: Color | null;
  secondaryTagIds: string[];
  parentId: string | null;
  /** When the task entered a done or cancelled status. */
  closedAt: number | null;
  description?: string;
  /**
   * The title and description text as search compares them (`normalizeSearch`). The synced
   * adapter sets it, since it does not carry the description itself; without it, search reads
   * the title and `description`.
   */
  searchText?: string;
  /** Set on the workspace board, which gathers several projects' tasks. */
  projectId?: string;
  /** When the task was created; the Added sort reads it. */
  createdAt?: string;
  /** When the task last changed, from its activity log; the Updated sort reads it. */
  updatedAt?: string;
};

export type Project = {
  id: string;
  key: string | null;
  name: string;
  color: Color;
  icon: string | null;
  /** In board order: by category, then as arranged within it. */
  statuses: Status[];
  tags: Tag[];
  /** Overrides for the five rank names; an empty entry shows the default. */
  priorityNames: (string | null)[];
  /**
   * The projects a workspace board gathers. Its own statuses and tags are theirs together,
   * and each task belongs to the member its `projectId` names.
   */
  members?: Project[];
};

/** The project a task belongs to: itself, or on the workspace board, the task's member. */
export function projectOf(project: Project, task: Pick<Task, 'projectId'>): Project {
  return project.members?.find((member) => member.id === task.projectId) ?? project;
}

/**
 * A drop on a whole category rather than one of its statuses, as the workspace board's columns
 * take it: each task goes to its own project's default status there (spec, "The cross-project
 * board").
 */
export type CategoryTarget = `category:${Category}`;

export function categoryTarget(category: Category): CategoryTarget {
  return `category:${category}`;
}

export function targetCategory(statusId: string): Category | null {
  if (!statusId.startsWith('category:')) return null;
  const category = statusId.slice('category:'.length) as Category;
  return CATEGORIES.includes(category) ? category : null;
}

/**
 * A mirrored status column on the workspace board: every shown project's status of one name
 * within one category (spec, "The cross-project board"). Its id names the category and the
 * status's name as compared, so a status belongs to it by itself, wherever it comes from.
 */
export type LaneTarget = `lane:${Category}:${string}`;

/** Statuses match across projects by name, ignoring case, spacing and Unicode forms. */
export function statusKey(name: string) {
  return name.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * The lane a status mirrors into. The name is encoded, so the id carries no spaces or quotes:
 * columns list ids in space-separated attributes and select them by attribute.
 */
export function laneOf(status: Pick<Status, 'name' | 'category'>): LaneTarget {
  return `lane:${status.category}:${encodeURIComponent(statusKey(status.name))}`;
}

export function targetLane(id: string): { category: Category; key: string } | null {
  if (!id.startsWith('lane:')) return null;
  const rest = id.slice('lane:'.length);
  const at = rest.indexOf(':');
  if (at < 0) return null;
  const category = rest.slice(0, at) as Category;
  return CATEGORIES.includes(category) ? { category, key: rest.slice(at + 1) } : null;
}

/** The category a workspace board column stands for: a whole category's, or a lane's. */
export function columnCategory(id: string): Category | null {
  return targetCategory(id) ?? targetLane(id)?.category ?? null;
}

/**
 * A workspace board column: a lane, named and colored as the first shown project to have it
 * names it, or a whole category where the shown projects' statuses there differ.
 */
export type Lane = Status & {
  id: LaneTarget | CategoryTarget;
  /** Its statuses in the shown projects: one per project that has a lane, all of a category's. */
  statusIds: string[];
  /** The shown projects that have it, in board order. */
  projectIds: string[];
};

/**
 * The members a workspace board shows: those its project filter chose that still exist, or
 * every one when it chose none (or none of them is left).
 */
export function shownMembers(project: Project, projectIds: readonly string[]): Project[] {
  const members = project.members ?? [project];
  if (projectIds.length === 0) return members;
  const chosen = members.filter((member) => projectIds.includes(member.id));
  return chosen.length > 0 ? chosen : members;
}

const lanesByProject = new WeakMap<Project, Map<string, Lane[]>>();

/**
 * The shown projects' statuses as one set of columns, in the order work moves (backlog,
 * active, done, cancelled). Where every shown project with statuses in a category has the same
 * ones there, by name, the category shows them mirrored: a lane for each name, in the
 * projects' order merged. Where they differ, the category is one column of all its statuses,
 * whose cards name their own status. So projects that share a workflow show it as one board,
 * and ones that do not still line up by category.
 */
export function workspaceLanes(project: Project, projectIds: readonly string[] = []): Lane[] {
  let cache = lanesByProject.get(project);
  if (!cache) {
    cache = new Map();
    lanesByProject.set(project, cache);
  }
  const cacheKey = projectIds.join(' ');
  const known = cache.get(cacheKey);
  if (known) return known;
  const members = shownMembers(project, projectIds);
  const lanes: Lane[] = [];
  for (const category of CATEGORIES) {
    const order = mirrored(members, category);
    const having = members.filter((member) =>
      member.statuses.some((status) => status.category === category),
    );
    if (order.every((lane) => lane.projectIds.length === having.length)) lanes.push(...order);
    else
      lanes.push({
        id: categoryTarget(category),
        name: CATEGORY_NAMES[category],
        category,
        color: null,
        isDefault: false,
        statusIds: having.flatMap((member) =>
          member.statuses.filter((status) => status.category === category).map((s) => s.id),
        ),
        projectIds: having.map((member) => member.id),
      });
  }
  cache.set(cacheKey, lanes);
  return lanes;
}

/**
 * A category's lanes across `members`: one per status name, with the projects' own orders
 * merged in project order. Each project's statuses keep their order, and a status only some
 * have stands after the one it follows in theirs (or before the one it leads to, or at the end).
 */
function mirrored(members: Project[], category: Category): Lane[] {
  const order: Lane[] = [];
  for (const member of members) {
    const own = member.statuses.filter((status) => status.category === category);
    let after = -1;
    for (const [index, status] of own.entries()) {
      const id = laneOf(status);
      let at = order.findIndex((lane) => lane.id === id);
      if (at < 0) {
        const next = own
          .slice(index + 1)
          .map((later) => order.findIndex((lane) => lane.id === laneOf(later)))
          .find((found) => found >= 0);
        at = after >= 0 ? after + 1 : (next ?? order.length);
        order.splice(at, 0, {
          id,
          name: status.name.trim(),
          category,
          color: status.color ?? null,
          isDefault: false,
          statusIds: [],
          projectIds: [],
        });
      }
      const lane = order[at]!;
      lane.statusIds.push(status.id);
      if (!lane.projectIds.includes(member.id)) lane.projectIds.push(member.id);
      after = Math.max(after, at);
    }
  }
  return order;
}

const laneByStatus = new WeakMap<Project, Map<string, LaneTarget>>();

/** The lane a status of the board mirrors into, worked out once per board. */
export function statusLane(project: Project, statusId: string): LaneTarget | null {
  let lanes = laneByStatus.get(project);
  if (!lanes) {
    lanes = new Map(project.statuses.map((status) => [status.id, laneOf(status)]));
    laneByStatus.set(project, lanes);
  }
  return lanes.get(statusId) ?? null;
}

const columnByStatus = new WeakMap<Lane[], Map<string, Lane['id']>>();

/**
 * The column a status shows in on a workspace board scoped to `projectIds`: its lane, or its
 * category's column. A status of a project the scope leaves out takes its lane.
 */
export function statusColumn(
  project: Project,
  projectIds: readonly string[],
  statusId: string,
): Lane['id'] | null {
  const lanes = workspaceLanes(project, projectIds);
  let columns = columnByStatus.get(lanes);
  if (!columns) {
    columns = new Map(lanes.flatMap((lane) => lane.statusIds.map((id) => [id, lane.id] as const)));
    columnByStatus.set(lanes, columns);
  }
  return columns.get(statusId) ?? statusLane(project, statusId);
}

/**
 * Where a lane takes a task of `own`: its status of the lane's name, or, when the project has
 * none, its default status in the lane's category. Null for a task already in that category
 * with no such status, which stays where it is, and for a project with no status there.
 */
export function laneStatus(own: Project, task: Pick<Task, 'statusId'>, lane: string) {
  const target = targetLane(lane);
  if (!target) return null;
  const exact = own.statuses.find((status) => laneOf(status) === lane);
  if (exact) return exact;
  if (statusById(own, task.statusId)?.category === target.category) return null;
  return defaultStatus(own, target.category) ?? null;
}

const alignedBoards = new WeakMap<BoardData, Map<string, BoardData | null>>();

/**
 * The workspace board as one project's board, when every category's statuses match across the
 * projects it shows (`workspaceLanes` mirrors them all as lanes): the lanes are its statuses,
 * by their ids, and each task and shown project names its status by its lane. So the project
 * board's layout (a backlog rail, active columns, a closed rail) takes it as it is, and its
 * moves name lanes, which `alignedWrites` turns back into each task's own status. Null while
 * the statuses of some category differ. The same data and scope give the same board.
 */
export function alignedBoard(data: BoardData, projectIds: readonly string[]): BoardData | null {
  const workspace = data.project;
  if (!workspace.members) return null;
  let cache = alignedBoards.get(data);
  if (!cache) {
    cache = new Map();
    alignedBoards.set(data, cache);
  }
  const key = projectIds.join(' ');
  const known = cache.get(key);
  if (known !== undefined) return known;
  const columns = workspaceLanes(workspace, projectIds);
  const lanes = columns.filter(
    (column): column is Lane & { id: LaneTarget } => targetLane(column.id) !== null,
  );
  let aligned: BoardData | null = null;
  if (lanes.length > 0 && lanes.length === columns.length) {
    const laneById = new Map(lanes.flatMap((lane) => lane.statusIds.map((id) => [id, lane])));
    const shown = new Set(lanes.flatMap((lane) => lane.projectIds));
    const statuses: Status[] = lanes.map((lane) => ({
      id: lane.id,
      name: lane.name,
      category: lane.category,
      color: lane.color,
      // The first project to have the lane leads its category, so its defaults stand.
      isDefault: statusById(workspace, lane.statusIds[0]!)?.isDefault ?? false,
    }));
    const asLane = (status: Status): Status => {
      const lane = laneById.get(status.id);
      return lane ? { ...status, id: lane.id, name: lane.name, color: lane.color } : status;
    };
    const members: Project[] = workspace.members.map((member) =>
      shown.has(member.id) ? { ...member, statuses: member.statuses.map(asLane) } : member,
    );
    const onLane = (task: Task) => {
      const lane = laneById.get(task.statusId);
      return lane ? { ...task, statusId: lane.id } : task;
    };
    const project = { ...workspace, statuses, members };
    // A blocker names its own status, so the lanes know theirs by both.
    laneByStatus.set(
      project,
      new Map([
        ...lanes.map((lane) => [lane.id, lane.id] as const),
        ...[...laneById].map(([id, lane]) => [id, lane.id] as const),
      ]),
    );
    aligned = {
      ...data,
      project,
      tasks: data.tasks.map(onLane),
      hiddenTasks: data.hiddenTasks?.map(onLane),
    };
  }
  cache.set(key, aligned);
  return aligned;
}

/** Whether a board is the workspace board as one project's board (`alignedBoard`). */
export function isAligned(project: Project) {
  return (
    project.members !== undefined &&
    project.statuses.length > 0 &&
    project.statuses.every((status) => targetLane(status.id) !== null)
  );
}

/**
 * The status a lane takes a task to in its own project, from the workspace board's own data:
 * its status of the lane's name. Any other id is a status already.
 */
export function ownStatusId(data: BoardData, taskId: string, statusId: string) {
  if (targetLane(statusId) === null) return statusId;
  const task = [...data.tasks, ...(data.hiddenTasks ?? [])].find((item) => item.id === taskId);
  if (!task) return statusId;
  return (
    projectOf(data.project, task).statuses.find((status) => laneOf(status) === statusId)?.id ??
    statusId
  );
}

export function defaultStatus(project: Project, category: Category) {
  const statuses = project.statuses.filter((status) => status.category === category);
  return statuses.find((status) => status.isDefault) ?? statuses[0];
}

/**
 * Splits a send into one per status it reaches. A category target sends each task to its own
 * project's default status in that category, and leaves a task already in the category where
 * it is: putting a card back in its own column is not a move. A lane sends each task to its
 * own project's status of the lane's name, or where the project has none, as its category would.
 */
export function resolveSend(
  project: Project,
  tasks: Task[],
  taskIds: string[],
  statusId: string,
): { statusId: string; taskIds: string[] }[] {
  const category = targetCategory(statusId);
  const lane = targetLane(statusId);
  if (!category && !lane) return [{ statusId, taskIds }];
  const sends = new Map<string, string[]>();
  for (const id of taskIds) {
    const task = tasks.find((item) => item.id === id);
    if (!task) continue;
    const own = projectOf(project, task);
    let target: Status | null | undefined;
    if (lane) target = laneStatus(own, task, statusId);
    else if (category && statusById(own, task.statusId)?.category !== category)
      target = defaultStatus(own, category);
    if (!target || target.id === task.statusId) continue;
    sends.set(target.id, [...(sends.get(target.id) ?? []), id]);
  }
  return [...sends].map(([target, ids]) => ({ statusId: target, taskIds: ids }));
}

export function priorityName(project: Project, priority: Priority) {
  return project.priorityNames[priority - 1] || DEFAULT_PRIORITY_NAMES[priority - 1]!;
}

export function isClosed(category: Category) {
  return category === 'done' || category === 'cancelled';
}

export function statusById(project: Project, id: string) {
  return project.statuses.find((status) => status.id === id);
}

/** The color a card takes: its primary tag's root. */
export function taskColor(project: Project, task: Task): Color | null {
  if (task.primaryTagColor !== undefined) return task.primaryTagColor;
  let tag = project.tags.find((item) => item.id === task.primaryTagId);
  while (tag?.parentId) {
    const parent = project.tags.find((item) => item.id === tag?.parentId);
    if (!parent) break;
    tag = parent;
  }
  return tag?.color ?? null;
}

export function identifier(project: Project, task: Task) {
  return taskIdentifier(projectOf(project, task), task);
}

/** Priority first, then manual order. The order of every column and gallery. */
export function compareTasks(a: Task, b: Task) {
  return compareTaskRows(a, b);
}

/** Closed work reads newest first. */
export function compareClosed(a: Task, b: Task) {
  return (b.closedAt ?? 0) - (a.closedAt ?? 0) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export function subtasksOf(tasks: Task[], parentId: string) {
  return tasks
    .filter((task) => task.parentId === parentId)
    .sort(
      (a, b) =>
        comparePositions(a.position, b.position) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
}

const asideByData = new WeakMap<BoardData, ReadonlySet<string>>();

/**
 * A task's status category. On the workspace board drawn as lanes, a project left out of the
 * scope keeps its own statuses, which only its member project lists.
 */
function categoryOf(data: BoardData, task: Task) {
  return (
    (
      statusById(data.project, task.statusId) ??
      statusById(projectOf(data.project, task), task.statusId)
    )?.category ?? 'backlog'
  );
}

function timeOf(at: string | undefined) {
  const value = at === undefined ? Number.NaN : Date.parse(at);
  return Number.isNaN(value) ? null : value;
}

/**
 * The parents that step aside while subtasks are cards (spec, "Subtasks on the board"): their
 * subtasks stand for them in the columns, so the parent is not a card of its own. An open parent
 * is aside while any of its subtasks is open, and once the last closes until it completes with
 * them (the server completes it when one of them is done), so it does not flash back into its
 * column on the way to Closed. One left open with every subtask closed (all cancelled, or
 * reopened after they finished) is work again and comes back. A closed parent, and a task with
 * no subtasks, is never aside.
 */
export function parentsAside(data: BoardData): ReadonlySet<string> {
  const known = asideByData.get(data);
  if (known) return known;
  const children = new Map<string, Task[]>();
  for (const task of data.tasks) {
    if (task.parentId === null) continue;
    const list = children.get(task.parentId);
    if (list) list.push(task);
    else children.set(task.parentId, [task]);
  }
  const category = (task: Task) => categoryOf(data, task);
  const aside = new Set<string>();
  for (const task of data.tasks) {
    const subtasks = children.get(task.id);
    if (!subtasks || isClosed(category(task))) continue;
    if (subtasks.some((subtask) => !isClosed(category(subtask)))) {
      aside.add(task.id);
      continue;
    }
    // Every subtask is closed: one is done and the parent was last touched before the last of
    // them closed, so its completion is on its way.
    const touched = timeOf(task.updatedAt ?? task.createdAt);
    const done = subtasks.filter((subtask) => category(subtask) === 'done');
    const lastClosed = Math.max(...subtasks.map((subtask) => subtask.closedAt ?? 0));
    if (done.length > 0 && touched !== null && lastClosed >= touched) aside.add(task.id);
  }
  asideByData.set(data, aside);
  return aside;
}

const aloneByData = new WeakMap<BoardData, ReadonlySet<string>>();

/**
 * The subtasks that stand as cards of their own while subtasks stay with their parent (spec,
 * "Subtasks on the board"): open work under a closed parent, which would otherwise be found
 * only in a closed card's list, and work that closed after its parent did, so a card finished
 * there stays in the column it was dropped in. A subtask whose parent is not on the board
 * stands alone while it is open. A family that closed together stays together.
 */
export function subtasksAlone(data: BoardData): ReadonlySet<string> {
  const known = aloneByData.get(data);
  if (known) return known;
  const byId = new Map(data.tasks.map((task) => [task.id, task]));
  const closed = (task: Task) => isClosed(categoryOf(data, task));
  const alone = new Set<string>();
  for (const task of data.tasks) {
    if (task.parentId === null) continue;
    const parent = byId.get(task.parentId);
    if (!parent) {
      if (!closed(task)) alone.add(task.id);
      continue;
    }
    if (!closed(parent)) continue;
    if (
      !closed(task) ||
      (task.closedAt !== null && parent.closedAt !== null && task.closedAt > parent.closedAt)
    )
      alone.add(task.id);
  }
  aloneByData.set(data, alone);
  return alone;
}

/**
 * Whether a task is a card of its own on the board: by default top-level tasks are, with their
 * subtasks under them, and a subtask standing alone (`subtasksAlone`); with subtasks as cards
 * every task is, but a parent aside.
 */
export function isCard(data: BoardData, task: Task, subtasksAsCards: boolean) {
  if (subtasksAsCards) return !parentsAside(data).has(task.id);
  return task.parentId === null || subtasksAlone(data).has(task.id);
}

/** The card a task is shown on: its own, or its parent's while it is tucked under it. */
export function cardIdOf(data: BoardData, task: Task, subtasksAsCards: boolean) {
  return task.parentId === null || isCard(data, task, subtasksAsCards) ? task.id : task.parentId;
}

/**
 * Whether a drop can make `taskId` a subtask of `parentId` (spec, "Subtask"): both on the
 * board and in one project, the parent top-level and not already its parent, and the task
 * with no subtasks of its own, trashed ones included, as the server counts them.
 */
export function canNest(data: BoardData, taskId: string, parentId: string) {
  if (taskId === parentId) return false;
  const task = data.tasks.find((item) => item.id === taskId);
  const parent = data.tasks.find((item) => item.id === parentId);
  if (!task || !parent) return false;
  if (parent.parentId !== null || task.parentId === parentId) return false;
  if ((task.projectId ?? null) !== (parent.projectId ?? null)) return false;
  const hasSubtasks = (item: Task) => item.parentId === taskId;
  return !data.tasks.some(hasSubtasks) && !(data.hiddenTasks ?? []).some(hasSubtasks);
}

/** Where a move puts a task. */
export type Placement = {
  /** Omit to keep the task's status, as when reordering a gallery of mixed statuses. */
  statusId?: string;
  priority: Priority;
  /**
   * Index among `peers`: the tasks shown in the destination's priority zone, in order,
   * without the moved task.
   */
  index: number;
  peers: Task[];
};

/** A task's place on the board: what one move writes, all three together (ADR 0008). */
export type Place = { statusId: string; priority: Priority; position: string };

export function placeOf(task: Task): Place {
  return { statusId: task.statusId, priority: task.priority, position: task.position };
}

function withStatus(project: Project, task: Task, statusId: string, now: number): Task {
  if (statusId === task.statusId) return task;
  const from = statusById(project, task.statusId);
  const to = statusById(project, statusId);
  if (!to) return task;
  const wasClosed = from ? isClosed(from.category) : false;
  const closes = isClosed(to.category);
  return {
    ...task,
    statusId,
    // Stamped on entering a closed category and cleared on reopening; moving between two
    // closed statuses keeps the first time.
    closedAt: closes ? (wasClosed ? task.closedAt : now) : null,
  };
}

/** The task as it is once moved to `place`. */
export function moveTo(project: Project, task: Task, place: Place, now = Date.now()): Task {
  const moved = withStatus(project, task, place.statusId, now);
  // A subtask's position orders it among its parent's subtasks, not in a column, so a
  // card that stands for one keeps it.
  const position = task.parentId === null ? place.position : task.position;
  return { ...moved, priority: place.priority, position };
}

/** Where a placement puts a task, worked out from the peers it was shown among. */
export function placementPlace(task: Task, placement: Placement): Place {
  const peers = placement.peers.filter((peer) => peer.id !== task.id);
  const index = Math.max(0, Math.min(placement.index, peers.length));
  const before = peers[index - 1];
  const after = peers[index];
  const statusId = placement.statusId ?? task.statusId;
  // Put down where it already was: nothing to write.
  if (
    statusId === task.statusId &&
    placement.priority === task.priority &&
    (!before || compareTasks(before, task) < 0) &&
    (!after || compareTasks(task, after) < 0)
  )
    return placeOf(task);
  return {
    statusId,
    priority: placement.priority,
    position: positionBetween(before?.position ?? null, after?.position ?? null),
  };
}

/** Moves one task to an exact place in a priority zone. */
export function placeTask(
  project: Project,
  tasks: Task[],
  taskId: string,
  placement: Placement,
  now = Date.now(),
): Task[] {
  return tasks.map((task) =>
    task.id === taskId ? moveTo(project, task, placementPlace(task, placement), now) : task,
  );
}

/**
 * Whether another device moved a task while this one held it: its status, priority or parent
 * is no longer what the person saw when they picked it up. The server would keep its own
 * values over a move made from that view (ADR 0005), so the board does not send one.
 */
export function movedElsewhere(seen: Task, live: Task | undefined) {
  return (
    live === undefined ||
    live.statusId !== seen.statusId ||
    live.priority !== seen.priority ||
    live.parentId !== seen.parentId
  );
}

/**
 * Sends tasks to a status without choosing a place: each keeps its priority and lands at the
 * top of that priority's zone, in the order given.
 */
export function sendToStatus(
  project: Project,
  tasks: Task[],
  taskIds: string[],
  statusId: string,
  now = Date.now(),
): Task[] {
  let next = tasks;
  // Last first, so the first id ends up on top.
  for (const taskId of [...taskIds].reverse()) {
    const task = next.find((item) => item.id === taskId);
    if (!task || task.statusId === statusId) continue;
    const peers = next
      .filter(
        (item) =>
          item.statusId === statusId &&
          item.priority === task.priority &&
          item.parentId === task.parentId,
      )
      .sort(compareTasks);
    next = placeTask(
      project,
      next,
      taskId,
      { statusId, priority: task.priority, index: 0, peers },
      now,
    );
  }
  return next;
}

export type PriorityGroup = { priority: Priority; tasks: Task[] };

/** Splits an ordered list into the five priority zones, empty ones included. */
export function groupByPriority(tasks: Task[]): PriorityGroup[] {
  return PRIORITIES.map((priority) => ({
    priority,
    tasks: tasks.filter((task) => task.priority === priority),
  }));
}

/**
 * Which of a board's tasks take part in relations its filter can choose, as the real boards
 * derive them from synced relations (`boardRelations`). The prototype has none.
 */
export type BoardRelations = {
  /** Tasks with an open blocker, as the card's blocked badge counts them. */
  blocked: ReadonlySet<string>;
  /** Open tasks blocking another open task that is not in the trash. */
  blocking: ReadonlySet<string>;
  /** Tasks that duplicate, or are duplicated by, a task that is not in the trash. */
  duplicates: ReadonlySet<string>;
};

export type BoardData = {
  project: Project;
  tasks: Task[];
  hiddenTasks?: Task[];
  relations?: BoardRelations;
  /** The GitHub releases its filter can choose, where the board has any (ADR 0017). */
  releases?: BoardReleases;
};

/** Statuses in their board groups, closed ones together, keeping the order they come in. */
export function byCategory<T extends { category: Category }>(statuses: readonly T[]) {
  const groups: { name: string; statuses: T[] }[] = [
    { name: 'Backlog', statuses: [] },
    { name: 'Active', statuses: [] },
    { name: 'Closed', statuses: [] },
  ];
  const slot: Record<Category, number> = { backlog: 0, active: 1, done: 2, cancelled: 2 };
  for (const status of statuses) groups[slot[status.category]]!.statuses.push(status);
  return groups;
}

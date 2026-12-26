import {
  type ActivityEntry,
  type Comment,
  type CommentBody,
  commentExcerpt,
  isTaskTrashed,
  type Mentionable,
  type MentionNames,
  mentionNames,
  type Project,
  type Status,
  type Task,
  type TaskNotification,
  taskIdentifier,
  withMentionNames,
} from '@throw/shared';
import { useCallback, useMemo, useState } from 'react';
import {
  dayLabel,
  entryLines,
  type HistoryContext,
  type HistoryLine,
  leadLine,
} from '@/components/TaskDetails/history';
import {
  signedInUserId,
  useActivity,
  useComments,
  useLocalRowsReady,
  useProjects,
  useStatuses,
  useTasks,
} from './collections';
import { useMentionables } from './mentionables';

/**
 * A workspace's activity, all projects at once: its tasks' log entries (ADR 0006) and comments
 * merged newest first, each with its task, project and who made it. It reads only the synced
 * collections, so it works offline and shows the reader's own changes too.
 *
 * Building it is split so a long workspace stays cheap: `indexActivity` sorts and classifies
 * rows without wording them, `filterActivity` narrows that index, and only the page shown is
 * worded (`formatActivity`, through a cache in `createActivityFormatter`).
 */

/** Who made a change, as the feed's Actor filter groups them. */
export type ActivityActorClass = 'you' | 'agents' | 'github' | 'others';

/** What a row is about, as the feed's Kind filter groups them. */
export type ActivityFeedKind = 'comments' | 'status' | 'other';

export type ActivityFilter = {
  /** One project's activity, or null for the whole workspace. */
  projectId: string | null;
  actor: 'all' | ActivityActorClass;
  kind: 'all' | ActivityFeedKind;
};

export const ALL_ACTIVITY: ActivityFilter = { projectId: null, actor: 'all', kind: 'all' };

export type ActivityActor = {
  /** What made it: a person in the app, an agent through MCP, or the GitHub integration. */
  type: 'user' | 'agent' | 'github';
  class: ActivityActorClass;
  /** As the feed names them: `You`, a member's or agent's name, or `GitHub`. */
  name: string;
  /** The account that sent the write, which an agent's change keeps too (its owner's). */
  userId: string | null;
  agentId: string | null;
  /** Whether the account behind it is the reader's, their own agents included. */
  isCurrentUser: boolean;
};

export type ActivityTask = Pick<Task, 'id' | 'title' | 'projectId'> & {
  /** `THR-12`, or null until the project's key and the task's number have synced. */
  key: string | null;
  /** In the trash itself, under a trashed parent, or in a trashed project. */
  trashed: boolean;
};

export type ActivityProject = Pick<Project, 'id' | 'name' | 'key' | 'color' | 'icon' | 'deletedAt'>;

/** One row of the index: sorted, classified and paired, but not yet worded. */
export type ActivityRef = {
  id: string;
  /** When the server received it; null for a comment written here that has not synced. */
  at: string | null;
  actorClass: ActivityActorClass;
  kind: ActivityFeedKind;
  task: Task;
  project: Project;
} & ({ type: 'entry'; entry: ActivityEntry } | { type: 'comment'; comment: Comment });

type Shared = {
  id: string;
  at: string | null;
  /** A comment the server has not received yet, dated when it does. */
  pending: boolean;
  kind: ActivityFeedKind;
  task: ActivityTask;
  project: ActivityProject;
  actor: ActivityActor;
};

/** A row as the feed draws it. */
export type ActivityItem =
  | (Shared & {
      type: 'entry';
      entry: ActivityEntry;
      /** The task history's own wording of the write (`entryLines`). */
      lines: HistoryLine[];
      /** The line the write is marked by (`leadLine`). */
      lead: HistoryLine | undefined;
    })
  | (Shared & {
      type: 'comment';
      comment: Comment;
      /** The body with each mention named as the workspace's participants are now. */
      body: CommentBody;
      /** The comment on one line, mentions as `@Name`. */
      excerpt: string;
      replyToId: string | null;
      edited: boolean;
    });

export type ActivitySources = {
  entries: readonly ActivityEntry[];
  comments: readonly Comment[];
  tasks: readonly Task[];
  projects: readonly Project[];
  /** For a status line's glyph; one deleted since draws the line's own mark. */
  statuses?: readonly Status[];
  /** The workspace's members and agents, for their names (`useMentionables`). */
  mentionables: readonly Mentionable[];
  currentUserId: string | null;
};

/** Changes and comments of the GitHub integration, which have no user (ADR 0017). */
const isGithub = (row: Pick<ActivityEntry, 'userId' | 'viaTokenName'>) =>
  row.userId === null && row.viaTokenName === 'GitHub';

/**
 * Who a row is from, as the Actor filter groups them. An agent's change counts as the agent's
 * even when it is the reader's own agent: it came through a token, not the reader's hand.
 */
export function actorClass(
  row: Pick<ActivityEntry, 'userId' | 'viaTokenName' | 'viaAgentId'>,
  currentUserId: string | null,
): ActivityActorClass {
  if (isGithub(row)) return 'github';
  if (row.viaAgentId != null || row.viaTokenName != null) return 'agents';
  if (currentUserId !== null && row.userId === currentUserId) return 'you';
  return 'others';
}

/**
 * What a log entry is about: a status move (in a write that also changed other fields, the
 * move is what matters most), or anything else, creation and refused moves included.
 */
export function entryKind(entry: Pick<ActivityEntry, 'kind' | 'changes'>): ActivityFeedKind {
  // As in the task history: a refused move, or one to the status it had, moved nothing.
  return entry.kind === 'updated' &&
    entry.changes.some(
      (change) =>
        change.field === 'statusId' && change.applied && change.previous !== change.requested,
    )
    ? 'status'
    : 'other';
}

/** Who made a row: a person, GitHub, or an agent by its own name. */
export function resolveActor(
  row: Pick<ActivityEntry, 'userId' | 'viaTokenName' | 'viaAgentId'>,
  currentUserId: string | null,
  people: ReadonlyMap<string, Mentionable>,
): ActivityActor {
  const kind = actorClass(row, currentUserId);
  const userId = row.userId;
  const agentId = row.viaAgentId ?? null;
  const isCurrentUser = currentUserId !== null && userId === currentUserId;
  const base = { userId, agentId, isCurrentUser, class: kind };
  if (kind === 'github') return { ...base, type: 'github', name: 'GitHub' };
  if (kind === 'agents') {
    // The agent alone: the token it came through is the History tab's detail, noise here.
    // A token from before agents (or one whose agent this device has not heard of) is its name.
    const agentName = agentId ? people.get(`agent:${agentId}`)?.name : undefined;
    const name = agentName ?? row.viaTokenName ?? 'An agent';
    return { ...base, type: 'agent', name };
  }
  if (kind === 'you') return { ...base, type: 'user', name: 'You' };
  const name = userId
    ? (people.get(`person:${userId}`)?.name ?? 'Another member')
    : 'Deleted member';
  return { ...base, type: 'user', name };
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Newest first, by the server's time and then id, as a task's timeline orders them in reverse.
 * Comments the server has not dated yet will be dated after everything here, so they lead,
 * newest written first (their ids are UUIDv7 made on the device).
 */
export function compareActivity(
  a: Pick<ActivityRef, 'id' | 'at'>,
  b: Pick<ActivityRef, 'id' | 'at'>,
) {
  if (a.at === null || b.at === null) {
    if (a.at !== b.at) return a.at === null ? -1 : 1;
    return compare(b.id, a.id);
  }
  return compare(b.at, a.at) || compare(b.id, a.id);
}

export type IndexOptions = {
  /** Keeps rows of trashed tasks and projects, left out by default as the boards leave them. */
  includeTrashed?: boolean;
};

/**
 * Every log entry and comment of the workspace, newest first, paired with its task and project
 * and classified for the filters. Rows whose task or project this device does not hold are
 * left out, as are entries that name no field (as in the task's timeline).
 */
export function indexActivity(
  sources: Pick<ActivitySources, 'entries' | 'comments' | 'tasks' | 'projects' | 'currentUserId'>,
  workspaceId: string,
  options: IndexOptions = {},
): ActivityRef[] {
  const projects = new Map<string, Project>();
  for (const project of sources.projects)
    if (project.workspaceId === workspaceId) projects.set(project.id, project);
  const tasks = new Map<string, Task>();
  for (const task of sources.tasks) if (projects.has(task.projectId)) tasks.set(task.id, task);
  const trashed = (task: Task, project: Project) =>
    isTaskTrashed(task, task.parentId === null ? null : tasks.get(task.parentId), project);
  const place = (row: { workspaceId: string; taskId: string }) => {
    if (row.workspaceId !== workspaceId) return null;
    const task = tasks.get(row.taskId);
    const project = task && projects.get(task.projectId);
    if (!task || !project) return null;
    if (!options.includeTrashed && trashed(task, project)) return null;
    return { task, project };
  };
  const refs: ActivityRef[] = [];
  for (const entry of sources.entries) {
    if (entry.changes.length === 0) continue;
    const placed = place(entry);
    if (!placed) continue;
    refs.push({
      type: 'entry',
      id: entry.id,
      at: entry.createdAt,
      actorClass: actorClass(entry, sources.currentUserId),
      kind: entryKind(entry),
      entry,
      ...placed,
    });
  }
  for (const comment of sources.comments) {
    const placed = place(comment);
    if (!placed) continue;
    refs.push({
      type: 'comment',
      id: comment.id,
      at: comment.createdAt,
      actorClass: actorClass(comment, sources.currentUserId),
      kind: 'comments',
      comment,
      ...placed,
    });
  }
  return refs.sort(compareActivity);
}

/** The index narrowed by project, actor and kind, keeping its order. */
export function filterActivity(refs: readonly ActivityRef[], filter: ActivityFilter) {
  const { projectId, actor, kind } = filter;
  if (projectId === null && actor === 'all' && kind === 'all') return refs;
  return refs.filter(
    (ref) =>
      (projectId === null || ref.project.id === projectId) &&
      (actor === 'all' || ref.actorClass === actor) &&
      (kind === 'all' || ref.kind === kind),
  );
}

/** Words rows, caching each by its row so a page that grows words only what is new. */
export type ActivityFormatter = (ref: ActivityRef) => ActivityItem;

/**
 * A formatter over one set of sources. Make a new one when any of them changes: its cache
 * holds rows worded with the names and statuses they had. A row's own task and project come
 * with its ref, and a row is worded again when either is a new version.
 */
export function createActivityFormatter(
  sources: Pick<ActivitySources, 'tasks' | 'statuses' | 'mentionables' | 'currentUserId'>,
): ActivityFormatter {
  const tasks = new Map(sources.tasks.map((task) => [task.id, task]));
  const statuses = new Map((sources.statuses ?? []).map((status) => [status.id, status]));
  const people = new Map(
    sources.mentionables.map((person) => [`${person.kind}:${person.id}`, person]),
  );
  const names: MentionNames = mentionNames(sources.mentionables);
  const contexts = new WeakMap<Project, HistoryContext>();
  const contextOf = (project: Project) => {
    let context = contexts.get(project);
    if (!context) {
      context = {
        priorityNames: project.priorityNames,
        parentName: (id) => {
          const parent = tasks.get(id);
          return parent ? (taskIdentifier(project, parent) ?? undefined) : undefined;
        },
        status: (id) => statuses.get(id),
      };
      contexts.set(project, context);
    }
    return context;
  };
  const cache = new WeakMap<
    ActivityEntry | Comment,
    { item: ActivityItem; task: Task; project: Project }
  >();
  return (ref) => {
    const row = ref.type === 'entry' ? ref.entry : ref.comment;
    const { task, project } = ref;
    const cached = cache.get(row);
    if (cached?.task === task && cached.project === project) return cached.item;
    const shared: Shared = {
      id: ref.id,
      at: ref.at,
      pending: ref.at === null,
      kind: ref.kind,
      task: {
        id: task.id,
        key: taskIdentifier(project, task),
        title: task.title,
        projectId: task.projectId,
        trashed: isTaskTrashed(
          task,
          task.parentId === null ? null : tasks.get(task.parentId),
          project,
        ),
      },
      project: {
        id: project.id,
        name: project.name,
        key: project.key,
        color: project.color,
        icon: project.icon,
        deletedAt: project.deletedAt,
      },
      actor: resolveActor(row, sources.currentUserId, people),
    };
    let item: ActivityItem;
    if (ref.type === 'entry') {
      const lines = entryLines(ref.entry, contextOf(project));
      item = { ...shared, type: 'entry', entry: ref.entry, lines, lead: leadLine(lines) };
    } else {
      const { comment } = ref;
      item = {
        ...shared,
        type: 'comment',
        comment,
        body: withMentionNames(comment.body, names),
        // A comment can be files alone, which the feed does not read.
        excerpt: commentExcerpt(comment.body, 140, names) || 'Attached files',
        replyToId: comment.replyToId ?? null,
        edited: comment.editedAt !== null,
      };
    }
    cache.set(row, { item, task, project });
    return item;
  };
}

export type ActivityPage = {
  items: ActivityItem[];
  /** Rows the filter keeps, shown or not. */
  total: number;
  hasMore: boolean;
};

/** The first `limit` rows of an index, worded. */
export function formatActivity(
  refs: readonly ActivityRef[],
  format: ActivityFormatter,
  limit = Number.POSITIVE_INFINITY,
): ActivityPage {
  const shown = refs.length > limit ? refs.slice(0, limit) : refs;
  return { items: shown.map(format), total: refs.length, hasMore: refs.length > shown.length };
}

/** The feed in one call: index, filter and word the first `limit` rows. */
export function buildActivityFeed(
  sources: ActivitySources,
  workspaceId: string,
  filter: ActivityFilter = ALL_ACTIVITY,
  options: IndexOptions & { limit?: number } = {},
): ActivityPage {
  const refs = filterActivity(indexActivity(sources, workspaceId, options), filter);
  return formatActivity(refs, createActivityFormatter(sources), options.limit);
}

/** The local calendar day of a time, as `2026-12-13`, for grouping. */
export function localDayKey(at: string) {
  const date = new Date(at);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * How Activity gathers rows into cards (THR-292), a device preference: as it happened, one
 * hand's burst on a task to a card (`foldActivity`, the default), or all of a task's rows to one
 * card (`groupByTask`).
 */
export type ActivityGrouping = 'time' | 'task';

export type ActivityDay = {
  /** The local day, `YYYY-MM-DD`. */
  key: string;
  /** Today, Yesterday, or the date (`dayLabel`). */
  label: string;
  items: ActivityItem[];
  /** The day's rows as cards (`foldActivity` or `groupByTask`). */
  groups: ActivityGroup[];
};

/** Rows one card tells. */
export type ActivityGroup = {
  /** Steady while the card stands: its task's id, or a burst's first row's. */
  id: string;
  task: ActivityTask;
  project: ActivityProject;
  /** Newest first, as the feed has them. */
  items: ActivityItem[];
};

/**
 * How long one hand's changes to a task may go on and still share a card, from the first of
 * them: a burst of edits reads as one thing done, and what came later is told where it happened.
 */
export const FOLD_WINDOW_MS = 5 * 60_000;

/** Who made a row, as cards tell hands apart: the agent, not the account behind it. */
export const actorKey = (actor: ActivityActor) =>
  `${actor.type}:${actor.agentId ?? actor.userId ?? ''}:${actor.name}`;

/**
 * Newest-first rows as cards in the order they happened (THR-292): rows next to each other on
 * one task, by the same person or agent, fold into one card while they fall within
 * `FOLD_WINDOW_MS` of its first. Another task's row between them, another hand or a longer gap
 * starts a new card. Cards are made from the oldest row up, so a row arriving later joins the
 * newest card or starts one, and never splits a card already shown. Comments not yet synced
 * fold only with each other.
 */
export function foldActivity(
  items: readonly ActivityItem[],
  windowMs = FOLD_WINDOW_MS,
): ActivityGroup[] {
  const groups: ActivityGroup[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    const group = groups.at(-1);
    const first = group?.items[0];
    const near =
      first !== undefined &&
      (first.at === null || item.at === null
        ? first.at === item.at
        : Date.parse(item.at) - Date.parse(first.at) <= windowMs);
    if (
      group &&
      near &&
      group.task.id === item.task.id &&
      actorKey(group.items.at(-1)!.actor) === actorKey(item.actor)
    )
      group.items.push(item);
    else groups.push({ id: item.id, task: item.task, project: item.project, items: [item] });
  }
  for (const group of groups) group.items.reverse();
  return groups.reverse();
}

/**
 * Newest-first rows as one group per task, each where its task's newest row stands, so a card
 * holds all of a task's changes rather than one row each (THR-289).
 */
export function groupByTask(items: readonly ActivityItem[]): ActivityGroup[] {
  const groups = new Map<string, ActivityGroup>();
  for (const item of items) {
    const group = groups.get(item.task.id);
    if (group) group.items.push(item);
    else
      groups.set(item.task.id, {
        id: item.task.id,
        task: item.task,
        project: item.project,
        items: [item],
      });
  }
  return [...groups.values()];
}

/** Rows as cards, as `grouping` gathers them. */
export function groupActivity(items: readonly ActivityItem[], grouping: ActivityGrouping) {
  return grouping === 'task' ? groupByTask(items) : foldActivity(items);
}

/**
 * Newest-first rows under the local day they happened, named from `now`, as cards. A comment
 * not yet synced is dated `now`, which it will be once it is.
 */
export function activityDays(
  items: readonly ActivityItem[],
  now = new Date(),
  grouping: ActivityGrouping = 'time',
): ActivityDay[] {
  const days: ActivityDay[] = [];
  const today = now.toISOString();
  for (const item of items) {
    const at = item.at ?? today;
    const key = localDayKey(at);
    const day = days.at(-1);
    if (day?.key === key) day.items.push(item);
    else days.push({ key, label: dayLabel(at, now), items: [item], groups: [] });
  }
  for (const day of days) day.groups = groupActivity(day.items, grouping);
  return days;
}

/** How many rows a page of the feed adds. */
export const ACTIVITY_PAGE_SIZE = 50;

/**
 * The workspace's feed, kept up to date with sync, a page at a time: `loadMore` shows another
 * `pageSize` rows, and changing the filter starts again from one page. Only shown rows are
 * worded, and each once while the sources stand.
 */
export function useActivityFeed(
  workspaceId: string,
  filter: ActivityFilter = ALL_ACTIVITY,
  { pageSize = ACTIVITY_PAGE_SIZE, includeTrashed = false } = {},
) {
  const entries = useActivity();
  const comments = useComments();
  const { tasks, isLoading: tasksLoading } = useTasks();
  const { projects, isLoading: projectsLoading } = useProjects();
  const { statuses } = useStatuses();
  const mentionables = useMentionables(workspaceId);
  const index = useMemo(
    () =>
      indexActivity(
        { entries, comments, tasks, projects, currentUserId: signedInUserId },
        workspaceId,
        { includeTrashed },
      ),
    [entries, comments, tasks, projects, workspaceId, includeTrashed],
  );
  const { projectId, actor, kind } = filter;
  const refs = useMemo(
    () => filterActivity(index, { projectId, actor, kind }),
    [index, projectId, actor, kind],
  );
  const format = useMemo(
    () => createActivityFormatter({ tasks, statuses, mentionables, currentUserId: signedInUserId }),
    [tasks, statuses, mentionables],
  );
  // A new filter or workspace is a new list, read from its top: the pages shown belong to the
  // list they were loaded for, so a stale count is never formatted.
  const list = `${workspaceId}|${projectId}|${actor}|${kind}|${pageSize}`;
  const [shown, setShown] = useState({ list, limit: pageSize });
  const limit = shown.list === list ? shown.limit : pageSize;
  const page = useMemo(() => formatActivity(refs, format, limit), [refs, format, limit]);
  const loadMore = useCallback(
    () =>
      setShown((held) => ({
        list,
        limit: (held.list === list ? held.limit : pageSize) + pageSize,
      })),
    [list, pageSize],
  );
  // The log and comments load after the board's collections (`syncedLater`): until their
  // stored rows are in, an empty feed is not yet known to be empty.
  const localReady = useLocalRowsReady('projects', 'tasks', 'task_activity', 'comments');
  return { ...page, loadMore, isLoading: tasksLoading || projectsLoading || !localReady };
}

/** The part of an unread notification that says which of its task's activity is new. */
export type UnreadWindow = Pick<TaskNotification, 'taskId' | 'readAt' | 'eventCount'>;

/** What notifies (ADR 0023): a task made, a status moved or a comment. */
const notifies = (ref: ActivityRef) =>
  ref.type === 'comment' || ref.entry.kind === 'created' || ref.kind === 'status';

/**
 * Each notification's task's activity the reader has not read, newest first (THR-289): what
 * others (their own agents included) did since they last read it. Never read, it reaches back
 * to the event that began its unread count (`eventCount`), or all of it if the device holds
 * fewer. The reader's own changes in the app never notify, so they are left out.
 */
export function unreadActivity(
  rows: readonly UnreadWindow[],
  refs: readonly ActivityRef[],
): Map<string, ActivityRef[]> {
  const byTask = new Map<string, ActivityRef[]>();
  for (const ref of refs) {
    if (ref.actorClass === 'you' || ref.at === null) continue;
    const list = byTask.get(ref.task.id);
    if (list) list.push(ref);
    else byTask.set(ref.task.id, [ref]);
  }
  const unread = new Map<string, ActivityRef[]>();
  for (const row of rows) {
    const others = byTask.get(row.taskId) ?? [];
    if (row.readAt !== null) {
      const readAt = Date.parse(row.readAt);
      unread.set(
        row.taskId,
        others.filter((ref) => Date.parse(ref.at!) > readAt),
      );
      continue;
    }
    let counted = 0;
    let end = others.length;
    for (const [index, ref] of others.entries())
      if (notifies(ref) && ++counted === row.eventCount) {
        end = index + 1;
        break;
      }
    unread.set(row.taskId, others.slice(0, end));
  }
  return unread;
}

/** A task's unread activity, worded: its newest rows, and how many there are. */
export type UnreadItems = { items: ActivityItem[]; total: number };

const NO_UNREAD = new Map<string, UnreadItems>();

/**
 * Rows worded per task: more than a few cards tell, and a long backlog costs no more. Past it,
 * a task's oldest card counts the rest.
 */
export const UNREAD_ITEMS = 24;

/** One Unread card: a task's notification, and the rows of its unread activity it tells. */
export type UnreadCardGroup<Row> = {
  /** Steady while the card stands. */
  key: string;
  row: Row;
  items: ActivityItem[];
  /** The rows the card stands for, told or not. */
  total: number;
  /** Its newest row's time, or the notification's while the device holds none of them. */
  at: string;
  /** The newest of its task's cards, which says what is addressed to the reader. */
  lead: boolean;
};

/**
 * The unread notifications as cards (THR-292). By task, one card per notification, in the
 * notifications' order. By time, their unread activity as it happened, folded as All folds it
 * (`foldActivity`), so one task may have several cards; a task whose rows the device does not
 * hold yet is one card, at its latest event.
 */
export function unreadCards<Row extends { taskId: string; lastEventAt: string }>(
  rows: readonly Row[],
  activity: ReadonlyMap<string, UnreadItems>,
  grouping: ActivityGrouping,
): UnreadCardGroup<Row>[] {
  const whole = (row: Row): UnreadCardGroup<Row> => {
    const told = activity.get(row.taskId);
    return {
      key: row.taskId,
      row,
      items: told?.items ?? [],
      total: told?.total ?? 0,
      at: told?.items[0]?.at ?? row.lastEventAt,
      lead: true,
    };
  };
  if (grouping === 'task') return rows.map(whole);
  const byTask = new Map(rows.map((row) => [row.taskId, row]));
  const cards: UnreadCardGroup<Row>[] = [];
  const merged: ActivityItem[] = [];
  for (const row of rows) {
    const told = activity.get(row.taskId);
    if (told && told.items.length > 0) merged.push(...told.items);
    else cards.push(whole(row));
  }
  merged.sort(compareActivity);
  const seen = new Set<string>();
  const folded = foldActivity(merged).map((group) => {
    const row = byTask.get(group.task.id)!;
    const lead = !seen.has(row.taskId);
    seen.add(row.taskId);
    return {
      key: `${row.taskId}:${group.id}`,
      row,
      items: group.items,
      total: group.items.length,
      at: group.items[0]!.at ?? row.lastEventAt,
      lead,
    };
  });
  // A task's rows past those worded are counted on its oldest card.
  const oldest = new Map<string, UnreadCardGroup<Row>>();
  for (const card of folded) oldest.set(card.row.taskId, card);
  for (const [taskId, card] of oldest) {
    const told = activity.get(taskId)!;
    card.total += told.total - told.items.length;
  }
  cards.push(...folded);
  return cards.sort((a, b) => compare(b.at, a.at) || compare(a.key, b.key));
}

/**
 * The unread activity of each notification's task, worded as the feed words it. Reads the log
 * and comments, so they sync while Unread shows.
 */
export function useUnreadActivity(rows: readonly TaskNotification[], workspaceId: string) {
  const entries = useActivity();
  const comments = useComments();
  const { tasks } = useTasks();
  const { projects } = useProjects();
  const { statuses } = useStatuses();
  const mentionables = useMentionables(workspaceId);
  // Rows are a new array on every sync; what matters is which tasks and windows they name.
  const windows = rows.map((row) => `${row.taskId}|${row.readAt}|${row.eventCount}`).join(',');
  // biome-ignore lint/correctness/useExhaustiveDependencies: `windows` stands for `rows`
  const refs = useMemo(() => {
    const ids = new Set(rows.map((row) => row.taskId));
    if (ids.size === 0) return null;
    const index = indexActivity(
      {
        entries: entries.filter((entry) => ids.has(entry.taskId)),
        comments: comments.filter((comment) => ids.has(comment.taskId)),
        tasks,
        projects,
        currentUserId: signedInUserId,
      },
      workspaceId,
    );
    return unreadActivity(rows, index);
  }, [windows, entries, comments, tasks, projects, workspaceId]);
  const format = useMemo(
    () => createActivityFormatter({ tasks, statuses, mentionables, currentUserId: signedInUserId }),
    [tasks, statuses, mentionables],
  );
  return useMemo(() => {
    if (!refs) return NO_UNREAD;
    const worded = new Map<string, UnreadItems>();
    for (const [taskId, list] of refs)
      worded.set(taskId, { items: list.slice(0, UNREAD_ITEMS).map(format), total: list.length });
    return worded;
  }, [refs, format]);
}

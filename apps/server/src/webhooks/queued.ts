import { isDeepStrictEqual } from 'node:util';
import {
  MAX_QUEUED_CHANGES,
  MAX_QUEUED_SUBJECTS,
  TASK_FIELDS,
  type TaskRelationRole,
  WEBHOOK_CHANGE_TYPES,
  type WebhookEvent,
  type WebhookPayload,
  type WebhookQueued,
  type WebhookQueuedChange,
  type WebhookQueuedSubject,
} from '@throw/shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import {
  projects,
  statuses,
  tags,
  tasks,
  webhookDeliveries,
  webhookQuietModes,
  webhooks,
} from '../db/schema';
import { memberWorkspaces } from '../lib/workspaces';
import { typeOfEvent } from './filters';
import type { WebhookFold } from './fold';
import { isOwners, type Owner } from './quietMode';

type Queryable = Db | Transaction;

/** The fields an activity log item can name; a fold keys tags and relations apart. */
const LOGGED_FIELDS = new Set<string>([...TASK_FIELDS, 'position', 'relations']);
/**
 * The order changes are told in, what most changes the task's course first. A fold keeps its
 * values in a jsonb object, whose keys do not keep the order they were written in.
 */
const TOLD_ORDER = [
  'trashed',
  'statusId',
  'title',
  'priority',
  'size',
  'parentId',
  'primaryTagId',
  'secondaryTags',
  'relations',
  'description',
  'position',
];
const toldRank = (field: string) => {
  const rank = TOLD_ORDER.indexOf(field);
  return rank < 0 ? TOLD_ORDER.length : rank;
};

/**
 * One value a subject's deliveries change, from where their window began to where it is.
 * `known` says `from` is where it began: a fold's, not a payload's bare `statusTo`.
 */
type Net = { field: string; from: unknown; to: unknown; valued: boolean; known: boolean };

/** A task delivery's part in what its subject says. */
type TaskDelivery = {
  webhookId: string;
  taskId: string;
  event: WebhookEvent;
  changedFields: string[] | null;
  statusTo: NonNullable<WebhookPayload['statusTo']> | null;
  fold: WebhookFold | null;
};

/**
 * What a subject's unattempted task deliveries say together, as ending quiet mode sends them
 * at once, by the key their folds keep values under: where each value began in the window and
 * where it is now, without those that went back. A delivery queued unfolded (one that raced
 * quiet mode being turned on) names its fields, and its status only where it went.
 */
function netValues(deliveries: readonly TaskDelivery[]) {
  const values = new Map<string, Net>();
  const named = (field: string) => {
    if (!values.has(field))
      values.set(field, { field, from: null, to: null, valued: false, known: false });
  };
  for (const delivery of deliveries) {
    if (delivery.fold) {
      for (const [key, value] of Object.entries(delivery.fold.values)) {
        // A fold keeps endpoints even for a net move omitted from the notice.
        if (!delivery.changedFields?.includes(value.field)) continue;
        const prior = values.get(key);
        values.set(key, {
          field: value.field,
          from: prior?.known ? prior.from : value.from,
          to: value.to,
          valued: true,
          known: true,
        });
      }
      for (const field of delivery.fold.sticky)
        if (delivery.changedFields?.includes(field)) named(field);
      continue;
    }
    for (const field of delivery.changedFields ?? []) named(field);
    if (delivery.statusTo)
      values.set('statusId', {
        field: 'statusId',
        from: null,
        to: delivery.statusTo.id,
        valued: true,
        known: false,
      });
  }
  for (const [key, value] of values)
    if (value.known && isDeepStrictEqual(value.from, value.to)) values.delete(key);
  return values;
}

/** Where a task created in the window started: its creation's status, which no undo reaches. */
function createdStatus(deliveries: readonly TaskDelivery[]) {
  for (const delivery of deliveries) {
    const status = delivery.fold?.values.statusId;
    if (delivery.event === 'task.created' && status && typeof status.from === 'string')
      return status.from;
    if (delivery.event === 'task.created' && delivery.statusTo) return delivery.statusTo.id;
  }
  return null;
}

/** The ids a subject's changes name, so their names are read once for the whole answer. */
type Wanted = { statuses: Set<string>; tags: Set<string>; tasks: Set<string> };

const id = (value: unknown) => (typeof value === 'string' ? value : null);

function want(wanted: Wanted, key: string, net: Net) {
  const add = (set: Set<string>, ...ids: unknown[]) => {
    for (const value of ids) if (id(value)) set.add(id(value)!);
  };
  if (net.field === 'statusId') add(wanted.statuses, net.from, net.to);
  else if (net.field === 'primaryTagId') add(wanted.tags, net.from, net.to);
  else if (net.field === 'parentId') add(wanted.tasks, net.from, net.to);
  else if (key.startsWith('secondaryTags:')) add(wanted.tags, key.slice('secondaryTags:'.length));
  else if (key.startsWith('relations:')) add(wanted.tasks, key.split(':')[2]);
}

type Names = {
  statuses: Map<string, string>;
  tags: Map<string, string>;
  tasks: Map<string, string>;
};

/** A net value as the activity log's item for it, never with a description's text. */
function logged(key: string, net: Net, names: Names): WebhookQueuedChange | null {
  if (!LOGGED_FIELDS.has(net.field)) return null;
  const field = net.field as WebhookQueuedChange['field'];
  const valueless = { field, previous: null, requested: null, valued: false };
  if (!net.valued || field === 'description') return valueless;
  if (key.startsWith('github:')) return { ...valueless, relationId: key.slice('github:'.length) };
  if (key.startsWith('secondaryTags:')) {
    const tagId = key.slice('secondaryTags:'.length);
    const name = names.tags.get(tagId) ?? null;
    return {
      field,
      tagId,
      previous: net.from ? tagId : null,
      requested: net.to ? tagId : null,
      previousName: net.from ? name : null,
      requestedName: net.to ? name : null,
      valued: true,
    };
  }
  if (key.startsWith('relations:')) {
    const [, relation, other] = key.split(':') as [string, TaskRelationRole, string];
    const name = names.tasks.get(other) ?? null;
    return {
      field,
      relation,
      previous: net.from ? other : null,
      requested: net.to ? other : null,
      previousName: net.from ? name : null,
      requestedName: net.to ? name : null,
      valued: true,
    };
  }
  const lookup =
    field === 'statusId'
      ? names.statuses
      : field === 'primaryTagId'
        ? names.tags
        : field === 'parentId'
          ? names.tasks
          : null;
  const nameOf = (value: unknown) =>
    lookup && id(value) ? (lookup.get(id(value)!) ?? null) : null;
  return {
    field,
    previous: net.from,
    requested: net.to,
    ...(lookup ? { previousName: nameOf(net.from), requestedName: nameOf(net.to) } : {}),
    valued: true,
  };
}

async function readNames(queryable: Queryable, owner: Owner, wanted: Wanted) {
  const { workspaceId } = owner;
  const members = memberWorkspaces(queryable, owner.userId, workspaceId);
  const [statusRows, tagRows, taskRows] = await Promise.all([
    wanted.statuses.size
      ? queryable
          .select({ id: statuses.id, name: statuses.name })
          .from(statuses)
          .where(
            and(
              eq(statuses.workspaceId, workspaceId),
              inArray(statuses.workspaceId, members),
              inArray(statuses.id, [...wanted.statuses]),
            ),
          )
      : [],
    wanted.tags.size
      ? queryable
          .select({ id: tags.id, name: tags.name })
          .from(tags)
          .where(
            and(
              eq(tags.workspaceId, workspaceId),
              inArray(tags.workspaceId, members),
              inArray(tags.id, [...wanted.tags]),
            ),
          )
      : [],
    wanted.tasks.size
      ? queryable
          .select({
            id: tasks.id,
            name: sql<string>`${projects.key} || '-' || ${tasks.number}`,
          })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              eq(tasks.workspaceId, workspaceId),
              inArray(tasks.workspaceId, members),
              inArray(tasks.id, [...wanted.tasks]),
            ),
          )
      : [],
  ]);
  const map = (rows: { id: string; name: string }[]) =>
    new Map(rows.map((row) => [row.id, row.name]));
  return { statuses: map(statusRows), tags: map(tagRows), tasks: map(taskRows) };
}

/**
 * What the user's webhooks in a workspace have waiting to send (THR-253): what quiet mode
 * holds, or a window has yet to send. Only `pending` deliveries of turned-on webhooks count,
 * which is what ending quiet mode sends (retries on their own schedule). `held` deliveries
 * have nothing to say, so they are left out, as is `webhook.test`, which never waits.
 *
 * Grouped in the query by webhook and what each delivery announces (a task, or a project's
 * structure), so a long quiet spell answers in one row per subject. The subjects listed then
 * tell their tasks' net changes from the folds' values, as the activity log names them: the
 * owner's own workspace data, read while it waits, and never a description's or comment's text
 * or a receiver's address (ADR 0015).
 */
export async function queuedDeliveries(queryable: Queryable, owner: Owner): Promise<WebhookQueued> {
  const taskId = sql<string | null>`${webhookDeliveries.payload}->>'taskId'`;
  // A task's deliveries are one subject whatever project they name; the rest are a project's.
  const projectId = sql<
    string | null
  >`CASE WHEN ${webhookDeliveries.payload}->>'taskId' IS NULL THEN ${webhookDeliveries.payload}->>'projectId' END`;
  const waiting = and(
    eq(webhooks.userId, owner.userId),
    eq(webhooks.workspaceId, owner.workspaceId),
    inArray(webhooks.workspaceId, memberWorkspaces(queryable, owner.userId, owner.workspaceId)),
    eq(webhooks.enabled, true),
    eq(webhookDeliveries.status, 'pending'),
    sql`${webhookDeliveries.event} <> 'webhook.test'`,
  );
  const rows = await queryable
    .select({
      webhookId: webhookDeliveries.webhookId,
      name: webhooks.name,
      taskId,
      projectId,
      projectKey: sql<string | null>`max(${webhookDeliveries.payload}->>'projectKey')`,
      taskKey: sql<string | null>`max(${webhookDeliveries.payload}->>'taskKey')`,
      deliveries: sql<number>`count(*)::int`,
      comments: sql<number>`(count(*) FILTER (WHERE ${webhookDeliveries.event} LIKE 'comment.%'))::int`,
      retrying: sql<number>`(count(*) FILTER (WHERE ${webhookDeliveries.attempts} > 0))::int`,
      // Arrays of different lengths do not aggregate as arrays, so they are joined and split.
      changeTypes: sql<
        string | null
      >`string_agg(array_to_string(${webhookDeliveries.changeTypes}, ','), ',')`,
      untypedEvents: sql<
        string[] | null
      >`array_agg(DISTINCT ${webhookDeliveries.event}) FILTER (WHERE ${webhookDeliveries.changeTypes} IS NULL)`,
      latest: sql<number>`extract(epoch FROM max(coalesce((${webhookDeliveries.payload}->>'occurredAt')::timestamptz, ${webhookDeliveries.createdAt})))::float8`,
    })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(waiting)
    .groupBy(webhookDeliveries.webhookId, webhooks.name, taskId, projectId);

  type Row = (typeof rows)[number];
  const newestFirst = (a: { latest: number }, b: { latest: number }) => b.latest - a.latest;
  const byWebhook = new Map<string, { id: string; name: string; latest: number; rows: Row[] }>();
  for (const row of rows) {
    const entry = byWebhook.get(row.webhookId) ?? {
      id: row.webhookId,
      name: row.name,
      latest: Number.NEGATIVE_INFINITY,
      rows: [],
    };
    entry.rows.push(row);
    if (row.latest > entry.latest) entry.latest = row.latest;
    byWebhook.set(row.webhookId, entry);
  }
  const hooks = [...byWebhook.values()].sort(newestFirst).map((hook) => ({
    ...hook,
    shown: [...hook.rows].sort(newestFirst).slice(0, MAX_QUEUED_SUBJECTS),
  }));

  const shownRows = hooks.flatMap((hook) => hook.shown);
  const projectIds = [...new Set(shownRows.flatMap((row) => row.projectId ?? []))];

  const listedTasks = hooks.flatMap((hook) =>
    hook.shown.flatMap((row) =>
      row.taskId
        ? [
            and(
              eq(webhookDeliveries.webhookId, hook.id),
              sql`${webhookDeliveries.payload}->>'taskId' = ${row.taskId}`,
            ),
          ]
        : [],
    ),
  );
  // The listed tasks' own unattempted deliveries, oldest first, for what they change. A retry
  // keeps its own schedule and sends what it said when it was first claimed, so it is only
  // counted: it never joins what ending quiet mode sends at once.
  const taskDeliveries: TaskDelivery[] = listedTasks.length
    ? await queryable
        .select({
          webhookId: webhookDeliveries.webhookId,
          taskId: sql<string>`${webhookDeliveries.payload}->>'taskId'`,
          event: sql<WebhookEvent>`${webhookDeliveries.event}`,
          changedFields: sql<string[] | null>`${webhookDeliveries.payload}->'changedFields'`,
          statusTo: sql<TaskDelivery['statusTo']>`${webhookDeliveries.payload}->'statusTo'`,
          fold: webhookDeliveries.fold,
        })
        .from(webhookDeliveries)
        .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
        .where(
          and(
            waiting,
            eq(webhookDeliveries.attempts, 0),
            sql`${webhookDeliveries.event} LIKE 'task.%'`,
            or(...listedTasks),
          ),
        )
        .orderBy(webhookDeliveries.createdAt, webhookDeliveries.id)
    : [];
  const deliveriesOf = (webhookId: string, task: string) =>
    taskDeliveries.filter((row) => row.webhookId === webhookId && row.taskId === task);

  const wanted: Wanted = { statuses: new Set(), tags: new Set(), tasks: new Set() };
  const told = new Map<Row, { nets: Map<string, Net>; createdIn: string | null }>();
  for (const hook of hooks)
    for (const row of hook.shown) {
      if (!row.taskId) continue;
      const own = deliveriesOf(hook.id, row.taskId);
      const nets = netValues(own);
      const createdIn = createdStatus(own);
      if (createdIn) wanted.statuses.add(createdIn);
      for (const [key, net] of nets) want(wanted, key, net);
      told.set(row, { nets, createdIn });
    }
  const [names, projectRows] = await Promise.all([
    readNames(queryable, owner, wanted),
    projectIds.length
      ? queryable
          .select({ id: projects.id, name: projects.name, key: projects.key })
          .from(projects)
          .where(
            and(
              eq(projects.workspaceId, owner.workspaceId),
              inArray(
                projects.workspaceId,
                memberWorkspaces(queryable, owner.userId, owner.workspaceId),
              ),
              inArray(projects.id, projectIds),
            ),
          )
      : [],
  ]);
  const projectsById = new Map(projectRows.map((project) => [project.id, project]));

  const subject = (row: Row): WebhookQueuedSubject => {
    if (!row.taskId) {
      const project = row.projectId ? projectsById.get(row.projectId) : undefined;
      return {
        kind: 'structure',
        projectId: row.projectId,
        projectKey: project?.key ?? row.projectKey,
        projectName: project?.name ?? null,
        deliveries: row.deliveries,
      };
    }
    const types = new Set(row.changeTypes?.split(',') ?? []);
    // Deliveries queued before `change_types` say what they are by their event.
    for (const event of row.untypedEvents ?? [])
      types.add(typeOfEvent(event as WebhookEvent) ?? 'edited');
    const { nets, createdIn } = told.get(row)!;
    const statusMoved = nets.has('statusId');
    const ordered = [...nets].sort(
      ([a, first], [b, second]) =>
        toldRank(first.field) - toldRank(second.field) || a.localeCompare(b),
    );
    const changes = ordered.flatMap(([key, net]) =>
      // A move between columns lands somewhere in the new one, which is not news of its own.
      net.field === 'position' && statusMoved ? [] : (logged(key, net, names) ?? []),
    );
    const created = types.has('created');
    return {
      kind: 'task',
      taskId: row.taskId,
      taskKey: row.taskKey,
      deliveries: row.deliveries,
      comments: row.comments,
      retrying: row.retrying,
      changeTypes: WEBHOOK_CHANGE_TYPES.filter((type) => types.has(type)),
      created: created
        ? { statusName: createdIn ? (names.statuses.get(createdIn) ?? null) : null }
        : null,
      deleted: types.has('deleted'),
      changes: changes.slice(0, MAX_QUEUED_CHANGES),
      moreChanges: Math.max(0, changes.length - MAX_QUEUED_CHANGES),
    };
  };

  const [mode] = await queryable
    .select({ since: webhookQuietModes.since })
    .from(webhookQuietModes)
    .where(isOwners(owner));
  const listed = hooks.map((hook) => ({
    id: hook.id,
    name: hook.name,
    deliveries: hook.rows.reduce((sum, row) => sum + row.deliveries, 0),
    retrying: hook.rows.reduce((sum, row) => sum + row.retrying, 0),
    subjects: hook.shown.map(subject),
    moreSubjects: hook.rows.length - hook.shown.length,
  }));
  return {
    workspaceId: owner.workspaceId,
    quiet: mode !== undefined,
    deliveries: listed.reduce((sum, hook) => sum + hook.deliveries, 0),
    webhooks: listed,
  };
}

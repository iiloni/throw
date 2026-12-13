import {
  MAX_QUEUED_SUBJECTS,
  WEBHOOK_CHANGE_TYPES,
  type WebhookEvent,
  type WebhookQueued,
  type WebhookQueuedSubject,
} from '@throw/shared';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import type { Db, Transaction } from '../db/client';
import { projects, tasks, webhookDeliveries, webhookQuietModes, webhooks } from '../db/schema';
import { lockQuietWindows, WEBHOOK_CHANNEL } from './enqueue';
import { typeOfEvent } from './filters';

type Owner = { userId: string; workspaceId: string };

const isOwners = ({ userId, workspaceId }: Owner) =>
  and(eq(webhookQuietModes.userId, userId), eq(webhookQuietModes.workspaceId, workspaceId));

/**
 * The user's quiet mode in a workspace, and how many of their webhooks there are on: the app
 * offers the toggle only when there is something to pause, or quiet mode to end.
 */
export async function quietModeState(queryable: Db | Transaction, owner: Owner) {
  const [mode] = await queryable
    .select({ since: webhookQuietModes.since })
    .from(webhookQuietModes)
    .where(isOwners(owner));
  const [enabled] = await queryable
    .select({ count: count() })
    .from(webhooks)
    .where(
      and(
        eq(webhooks.userId, owner.userId),
        eq(webhooks.workspaceId, owner.workspaceId),
        eq(webhooks.enabled, true),
      ),
    );
  return {
    workspaceId: owner.workspaceId,
    quiet: mode !== undefined,
    since: mode?.since.toISOString() ?? null,
    enabledWebhooks: enabled?.count ?? 0,
  };
}

/**
 * Turns quiet mode on or off for the user's webhooks in a workspace (ADR 0015). Under the
 * workspace's webhook lock, like every write that folds or schedules waiting deliveries, so a
 * change queued meanwhile sees quiet mode either before or after the toggle, never between.
 *
 * Turning it on changes no delivery: the worker skips a paused webhook's deliveries, retries
 * included, and changes fold into what is waiting. Turning it off sends at once whatever has a
 * net change waiting, whatever its window, since the person has said they are done. Deliveries
 * held because nothing is left to say (an undone edit, a blank new task) stay held. Answers
 * whether anything changed.
 */
export async function setQuietMode(tx: Transaction, owner: Owner, quiet: boolean) {
  await lockQuietWindows(tx, owner.workspaceId);
  if (quiet) {
    const inserted = await tx
      .insert(webhookQuietModes)
      .values(owner)
      .onConflictDoNothing()
      .returning({ since: webhookQuietModes.since });
    return inserted.length > 0;
  }
  const ended = await tx
    .delete(webhookQuietModes)
    .where(isOwners(owner))
    .returning({ since: webhookQuietModes.since });
  if (!ended.length) return false;
  await tx
    .update(webhookDeliveries)
    .set({ nextAttemptAt: sql`clock_timestamp()` })
    .where(
      and(
        inArray(
          webhookDeliveries.webhookId,
          tx
            .select({ id: webhooks.id })
            .from(webhooks)
            .where(
              and(eq(webhooks.userId, owner.userId), eq(webhooks.workspaceId, owner.workspaceId)),
            ),
        ),
        eq(webhookDeliveries.status, 'pending'),
        eq(webhookDeliveries.attempts, 0),
      ),
    );
  // Retries kept their schedule, but the worker left them out of its next wake-up while paused.
  await tx.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`);
  return true;
}

/**
 * What the user's webhooks in a workspace have waiting to send (THR-253): what quiet mode
 * holds, or a window has yet to send. Only `pending` deliveries of turned-on webhooks count,
 * which is what ending quiet mode sends (retries on their own schedule). `held` deliveries
 * have nothing to say, so they are left out, as is `webhook.test`, which never waits.
 *
 * Grouped in the query by webhook and what each delivery announces (a task, or a project's
 * structure), so a long quiet spell answers in one row per subject. Names and keys only: never
 * a receiver's address, its secret or a comment's text (ADR 0015).
 */
export async function queuedDeliveries(
  queryable: Db | Transaction,
  owner: Owner,
): Promise<WebhookQueued> {
  const taskId = sql<string | null>`${webhookDeliveries.payload}->>'taskId'`;
  // A task's deliveries are one subject whatever project they name; the rest are a project's.
  const projectId = sql<
    string | null
  >`CASE WHEN ${webhookDeliveries.payload}->>'taskId' IS NULL THEN ${webhookDeliveries.payload}->>'projectId' END`;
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
      latest: sql<string>`max(coalesce((${webhookDeliveries.payload}->>'occurredAt')::timestamptz, ${webhookDeliveries.createdAt}))::text`,
    })
    .from(webhookDeliveries)
    .innerJoin(webhooks, eq(webhooks.id, webhookDeliveries.webhookId))
    .where(
      and(
        eq(webhooks.userId, owner.userId),
        eq(webhooks.workspaceId, owner.workspaceId),
        eq(webhooks.enabled, true),
        eq(webhookDeliveries.status, 'pending'),
        sql`${webhookDeliveries.event} <> 'webhook.test'`,
      ),
    )
    .groupBy(webhookDeliveries.webhookId, webhooks.name, taskId, projectId);

  type Row = (typeof rows)[number];
  // Postgres' text form of timestamps in one zone sorts as time does.
  const newestFirst = (a: { latest: string }, b: { latest: string }) =>
    b.latest.localeCompare(a.latest);
  const byWebhook = new Map<string, { id: string; name: string; latest: string; rows: Row[] }>();
  for (const row of rows) {
    const entry = byWebhook.get(row.webhookId) ?? {
      id: row.webhookId,
      name: row.name,
      latest: '',
      rows: [],
    };
    entry.rows.push(row);
    if (row.latest > entry.latest) entry.latest = row.latest;
    byWebhook.set(row.webhookId, entry);
  }
  const hooks = [...byWebhook.values()].sort(newestFirst).map((hook) => {
    const shown = [...hook.rows].sort(newestFirst).slice(0, MAX_QUEUED_SUBJECTS);
    return { ...hook, shown };
  });

  const shownRows = hooks.flatMap((hook) => hook.shown);
  const taskIds = [...new Set(shownRows.flatMap((row) => row.taskId ?? []))];
  const projectIds = [...new Set(shownRows.flatMap((row) => row.projectId ?? []))];
  const titles = new Map(
    taskIds.length
      ? (
          await queryable
            .select({ id: tasks.id, title: tasks.title })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, owner.workspaceId), inArray(tasks.id, taskIds)))
        ).map((task) => [task.id, task.title])
      : [],
  );
  const projectsById = new Map(
    projectIds.length
      ? (
          await queryable
            .select({ id: projects.id, name: projects.name, key: projects.key })
            .from(projects)
            .where(
              and(eq(projects.workspaceId, owner.workspaceId), inArray(projects.id, projectIds)),
            )
        ).map((project) => [project.id, project])
      : [],
  );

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
    for (const event of row.untypedEvents ?? []) {
      // Deliveries queued before `change_types` say what they are by their event.
      types.add(typeOfEvent(event as WebhookEvent) ?? 'edited');
    }
    return {
      kind: 'task',
      taskId: row.taskId,
      taskKey: row.taskKey,
      title: titles.get(row.taskId) ?? null,
      deliveries: row.deliveries,
      comments: row.comments,
      changeTypes: WEBHOOK_CHANGE_TYPES.filter((type) => types.has(type)),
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

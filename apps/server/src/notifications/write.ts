import {
  activityPushTag,
  activityPushText,
  DEFAULT_NOTIFICATION_SETTINGS,
  type NotificationActor,
  pushesActivity,
} from '@throw/shared';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Transaction } from '../db/client';
import {
  agents,
  notificationMutedProjects as muted,
  notificationSettings,
  taskNotifications as notifications,
  projects,
  tasks,
  user,
  workspaceMembers,
} from '../db/schema';
import type { WriteActor } from '../lib/writeActor';
import { type NotificationEvent, notificationKinds } from './events';
import { queueActivityPushes } from './push';

type Actor = WriteActor | { kind: 'github' };

async function describeActor(tx: Transaction, actor: Actor): Promise<NotificationActor> {
  if ('kind' in actor) return actor;
  if (actor.viaAgentId !== undefined) {
    const [agent] = await tx
      .select({ name: agents.name })
      .from(agents)
      .where(and(eq(agents.id, actor.viaAgentId), eq(agents.workspaceId, actor.workspaceId)));
    return { kind: 'agent', agentId: actor.viaAgentId, name: agent?.name ?? actor.viaTokenName };
  }
  const [account] = await tx
    .select({ name: user.name })
    .from(user)
    .where(eq(user.id, actor.userId));
  return { kind: 'user', id: actor.userId, name: account!.name };
}

const parent = alias(tasks, 'notification_parent');
const unread = sql`(${notifications.readAt} IS NULL OR ${notifications.lastEventAt} > ${notifications.readAt})`;

/** Called once per applied event, in its write transaction, after taking the webhook lock. */
export async function notifyTask(
  tx: Transaction,
  actor: Actor,
  taskId: string,
  event: NotificationEvent,
) {
  const self =
    'kind' in actor || actor.tokenId != null || actor.viaAgentId != null ? null : actor.userId;
  const recipients = await tx
    .select({
      userId: workspaceMembers.userId,
      workspaceId: tasks.workspaceId,
      projectId: tasks.projectId,
      title: tasks.title,
      key: projects.key,
      number: tasks.number,
      settings: notificationSettings,
    })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .leftJoin(parent, eq(parent.id, tasks.parentId))
    .innerJoin(workspaceMembers, eq(workspaceMembers.workspaceId, tasks.workspaceId))
    .leftJoin(notificationSettings, eq(notificationSettings.userId, workspaceMembers.userId))
    .leftJoin(
      muted,
      and(eq(muted.userId, workspaceMembers.userId), eq(muted.projectId, tasks.projectId)),
    )
    .where(
      and(
        eq(tasks.id, taskId),
        isNull(tasks.deletedAt),
        isNull(parent.deletedAt),
        isNull(projects.deletedAt),
        isNull(muted.userId),
        self === null ? undefined : ne(workspaceMembers.userId, self),
      ),
    )
    .orderBy(workspaceMembers.userId)
    .for('key share', { of: workspaceMembers });

  const rows = recipients.flatMap(
    ({ userId, workspaceId, projectId, title, key, number, settings }) => {
      const chosen = settings ?? DEFAULT_NOTIFICATION_SETTINGS;
      const kinds = notificationKinds(event, userId, chosen);
      const latestKind = kinds[0];
      if (!latestKind) return [];
      return [
        {
          push: pushesActivity(chosen.pushMode, kinds),
          userId,
          workspaceId,
          projectId,
          taskId,
          kinds,
          latestKind,
          hasMention: kinds.includes('mention'),
          latestSummary: {
            title,
            taskKey: `${key}-${number}`,
            ...(event.kind === 'comment' ? { commentId: event.commentId } : {}),
            ...(event.kind === 'status' ? { status: event.status } : {}),
          },
        },
      ];
    },
  );
  if (!rows.length) return;
  const latestActor = await describeActor(tx, actor);
  // Sent only once the write commits (`queueActivityPushes`), never while it holds its locks.
  await queueActivityPushes(
    tx,
    rows
      .filter((row) => row.push)
      .map(({ userId, workspaceId, projectId, latestKind, latestSummary }) => ({
        userId,
        message: {
          type: 'activity' as const,
          taskId,
          ...activityPushText(latestKind, latestActor, latestSummary),
          userId,
          workspaceId,
          projectId,
          taskKey: latestSummary.taskKey,
          notificationKind: latestKind,
          ...(latestSummary.commentId ? { commentId: latestSummary.commentId } : {}),
          tag: activityPushTag(userId, taskId),
        },
      })),
  );
  // Electric's timestamp parser keeps milliseconds. The client must be able to echo the
  // exact time back, and a concurrent write must advance even within the same millisecond.
  const now = sql`date_trunc('milliseconds', clock_timestamp())`;
  await tx
    .insert(notifications)
    .values(rows.map(({ push: _, ...row }) => ({ ...row, latestActor, lastEventAt: now })))
    .onConflictDoUpdate({
      target: [notifications.userId, notifications.taskId],
      set: {
        lastEventAt: sql`greatest(${now}, date_trunc('milliseconds', greatest(
          ${notifications.lastEventAt}, ${notifications.readAt})) + interval '1 millisecond')`,
        eventCount: sql`CASE WHEN ${unread} THEN ${notifications.eventCount} + 1 ELSE 1 END`,
        kinds: sql`CASE WHEN ${unread} THEN (
          SELECT jsonb_agg(DISTINCT kind ORDER BY kind)
          FROM jsonb_array_elements(${notifications.kinds} || excluded.kinds) AS items(kind)
        ) ELSE excluded.kinds END`,
        hasMention: sql`(${unread} AND ${notifications.hasMention}) OR excluded.has_mention`,
        latestKind: sql`excluded.latest_kind`,
        latestActor: sql`excluded.latest_actor`,
        latestSummary: sql`excluded.latest_summary`,
      },
    });
}

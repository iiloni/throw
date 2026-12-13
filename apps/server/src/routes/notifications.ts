import { zValidator } from '@hono/zod-validator';
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  markNotificationsReadSchema,
  type NotificationSettingsResponse,
  notificationSettingsSchema,
  updateNotificationSettingsSchema,
} from '@throw/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { type Db, db, type Transaction } from '../db/client';
import {
  notificationMutedProjects as muted,
  notificationSettings,
  projects,
  workspaceMembers,
} from '../db/schema';
import { requireUser } from '../lib/requireUser';
import { memberWorkspaces } from '../lib/workspaces';
import { markNotificationsRead } from '../notifications/read';

async function settings(
  query: Db | Transaction,
  userId: string,
): Promise<NotificationSettingsResponse> {
  const [row] = await query
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, userId));
  const mutes = await query
    .select({ id: muted.projectId })
    .from(muted)
    .where(
      and(eq(muted.userId, userId), inArray(muted.workspaceId, memberWorkspaces(query, userId))),
    )
    .orderBy(muted.projectId);
  return {
    ...(row ? notificationSettingsSchema.parse(row) : DEFAULT_NOTIFICATION_SETTINGS),
    mutedProjectIds: mutes.map(({ id }) => id),
  };
}

function setMuted(userId: string, projectId: string, mute: boolean) {
  return db.transaction(async (tx) => {
    const [project] = await tx
      .select({ workspaceId: projects.workspaceId })
      .from(projects)
      .innerJoin(
        workspaceMembers,
        and(
          eq(workspaceMembers.workspaceId, projects.workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      )
      .where(eq(projects.id, projectId))
      .for('key share');
    if (!project) return null;
    if (mute)
      await tx
        .insert(muted)
        .values({ userId, projectId, workspaceId: project.workspaceId })
        .onConflictDoNothing();
    else
      await tx.delete(muted).where(and(eq(muted.userId, userId), eq(muted.projectId, projectId)));
    return settings(tx, userId);
  });
}

const projectParam = zValidator('param', z.object({ projectId: z.uuid() }));

export const notificationRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .post('/read', zValidator('json', markNotificationsReadSchema), async (c) => {
    const result = await db.transaction((tx) =>
      markNotificationsRead(tx, c.get('user')!.id, c.req.valid('json')),
    );
    return result === 'not-found'
      ? c.json({ error: 'Workspace not found' }, 404)
      : c.json({ txid: result });
  })
  .get('/settings', async (c) => c.json(await settings(db, c.get('user')!.id)))
  .patch('/settings', zValidator('json', updateNotificationSettingsSchema), async (c) => {
    const userId = c.get('user')!.id;
    const patch = c.req.valid('json');
    return c.json(
      await db.transaction(async (tx) => {
        if (Object.keys(patch).length)
          await tx
            .insert(notificationSettings)
            .values({ userId, ...patch })
            .onConflictDoUpdate({ target: notificationSettings.userId, set: patch });
        return settings(tx, userId);
      }),
    );
  })
  .put('/muted-projects/:projectId', projectParam, async (c) => {
    const result = await setMuted(c.get('user')!.id, c.req.valid('param').projectId, true);
    return result ? c.json(result) : c.json({ error: 'Project not found' }, 404);
  })
  .delete('/muted-projects/:projectId', projectParam, async (c) => {
    const result = await setMuted(c.get('user')!.id, c.req.valid('param').projectId, false);
    return result ? c.json(result) : c.json({ error: 'Project not found' }, 404);
  });

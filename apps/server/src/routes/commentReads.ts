import { zValidator } from '@hono/zod-validator';
import { markCommentReadsSchema } from '@throw/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { taskCommentReads, tasks, workspaceMembers } from '../db/schema';
import { requireUser } from '../lib/requireUser';
import { currentTxid } from '../lib/txid';

/**
 * Records how far the signed-in user has read tasks' comments (THR-240). Each task keeps the
 * later of its stored time and the one sent, so a replayed or late write never makes old
 * comments unread again, and an unchanged task answers `{ txid: null }`. A time ahead of the
 * server's clock is cut to it, so a wrong device clock cannot mark comments not yet written as
 * read. A task the user cannot reach (purged meanwhile, or another workspace's) is skipped, as
 * the write is only a mark and there is nothing to refuse. Nothing else is touched: no
 * history, change feed or webhooks.
 */
export const commentReadRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .post('/', zValidator('json', markCommentReadsSchema), async (c) => {
    const userId = c.get('user')!.id;
    const timesByTask = new Map<string, string[]>();
    for (const { taskId, readAt } of c.req.valid('json').reads) {
      // PostgreSQL returns UUIDs in lowercase, regardless of the request's spelling.
      const key = taskId.toLowerCase();
      const times = timesByTask.get(key);
      if (times) times.push(readAt);
      else timesByTask.set(key, [readAt]);
    }
    const txid = await db.transaction(async (tx) => {
      const reachable = await tx
        .select({ id: tasks.id, workspaceId: tasks.workspaceId })
        .from(tasks)
        .innerJoin(
          workspaceMembers,
          and(
            eq(workspaceMembers.workspaceId, tasks.workspaceId),
            eq(workspaceMembers.userId, userId),
          ),
        )
        .where(inArray(tasks.id, [...timesByTask.keys()]))
        // Held until the insert, so a purge or a departure cannot break its foreign keys.
        .orderBy(tasks.id)
        .for('key share');
      if (reachable.length === 0) return null;
      const changed = await tx
        .insert(taskCommentReads)
        .values(
          reachable.map((task) => ({
            userId,
            taskId: task.id,
            workspaceId: task.workspaceId,
            // Compare at PostgreSQL's timestamp precision, including fractional seconds.
            readAt: sql`LEAST(GREATEST(${sql.join(
              timesByTask.get(task.id)!.map((time) => sql`${time}::timestamptz`),
              sql`, `,
            )}), now())`,
          })),
        )
        .onConflictDoUpdate({
          target: [taskCommentReads.userId, taskCommentReads.taskId],
          set: { readAt: sql`excluded.read_at` },
          // Only forward: Electric streams any write to a row, even one that changes nothing.
          setWhere: sql`excluded.read_at > task_comment_reads.read_at`,
        })
        .returning({ taskId: taskCommentReads.taskId });
      return changed.length > 0 ? await currentTxid(tx) : null;
    });
    return c.json({ txid });
  });

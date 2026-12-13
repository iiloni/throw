import type { MarkNotificationsRead } from '@throw/shared';
import { sql } from 'drizzle-orm';
import type { Transaction } from '../db/client';
import { currentTxid } from '../lib/txid';
import { isMember } from '../lib/workspaces';

/**
 * A batch may have several spellings of a UUID or times within a millisecond. Group and
 * compare them in Postgres. Catch-up only covers events through the supplied cutoff, so a
 * replay leaves later arrivals unread and never advances an already read task.
 */
export async function markNotificationsRead(
  tx: Transaction,
  userId: string,
  input: MarkNotificationsRead,
) {
  if (!Array.isArray(input) && !(await isMember(tx, userId, input.workspaceId))) return 'not-found';

  const requested = Array.isArray(input)
    ? sql`
    SELECT "taskId" AS task_id, least(max("readAt"), now()) AS until
    FROM jsonb_to_recordset(${JSON.stringify(input)}::jsonb) AS batch("taskId" uuid, "readAt" timestamptz)
    GROUP BY "taskId"
  `
    : sql`
    SELECT task_id, last_event_at AS until FROM task_notifications
    WHERE user_id = ${userId} AND workspace_id = ${input.workspaceId}
      ${input.projectId ? sql`AND project_id = ${input.projectId}` : sql``}
      AND (read_at IS NULL OR read_at < last_event_at)
      AND last_event_at <= least(${input.before}::timestamptz, now())
  `;

  // Take the task and membership locks before writing either private table. A concurrent
  // purge or departure must not break the comment read's FKs. Keep the timestamp in SQL
  // throughout so both records advance to exactly the same instant.
  const [result] = await tx.execute<{ changed: boolean }>(sql`
    WITH requested AS (${requested}), reachable AS MATERIALIZED (
      SELECT t.id, requested.until
      FROM requested JOIN tasks t ON t.id = requested.task_id
      JOIN workspace_members m ON m.workspace_id = t.workspace_id AND m.user_id = ${userId}
      ORDER BY t.id FOR KEY SHARE OF t, m
    ), marked AS (
      UPDATE task_notifications n SET read_at = r.until
      FROM reachable r
      WHERE n.user_id = ${userId} AND n.task_id = r.id
        AND (n.read_at IS NULL OR n.read_at < r.until)
      RETURNING n.user_id, n.workspace_id, n.task_id, n.read_at
    ), comments AS (
      INSERT INTO task_comment_reads (user_id, workspace_id, task_id, read_at)
      SELECT m.user_id, m.workspace_id, m.task_id, m.read_at
      FROM marked m JOIN notification_settings s ON s.user_id = m.user_id
      WHERE s.mark_comments_read_on_notification_read
      ORDER BY m.task_id
      ON CONFLICT (user_id, task_id) DO UPDATE SET read_at = excluded.read_at
      WHERE task_comment_reads.read_at < excluded.read_at
    )
    SELECT EXISTS (SELECT FROM marked) AS changed
  `);
  return result?.changed ? currentTxid(tx) : null;
}

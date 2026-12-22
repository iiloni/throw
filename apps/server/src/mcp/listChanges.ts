import {
  type ActivityChange,
  type ActivityKind,
  type CommentBody,
  type CommentMention,
  commentMentions,
  type McpInput,
  type McpOutput,
  type MentionNames,
  mentionHref,
} from '@throw/shared';
import { type SQL, sql } from 'drizzle-orm';
import { db, type Transaction } from '../db/client';
import type { HistoryField, structureActivity } from '../db/schema';
import type { McpActor } from '../lib/mcpTokens';
import { mentionsIn, mentionsYou } from '../lib/mentionables';
import { memberWorkspaces } from '../lib/workspaces';
import {
  type ChangeCursor,
  cursorFitsSnapshot,
  encodeChangeCursor,
  type FeedBoundary,
  type FeedSource,
  parseChangeCursor,
  snapshotBounds,
} from './changeCursor';
import { blocksToMarkdown } from './markdown';

type Output = McpOutput<'list_changes'>;
type Change = Output['changes'][number];

export class InvalidChangeCursor extends Error {
  constructor(readonly cursor: string) {
    super(
      'This change cursor is invalid for the current feed. Use the supplied cursor and read the board again, or start a time-based catch-up.',
    );
  }
}

type FeedRow = {
  id: string;
  source: FeedSource;
  txid: string;
  feed_order: string;
  project_id: string | null;
  project_key: string | null;
  task_id: string | null;
  task_title: string | null;
  task_number: number | null;
  entity_id: string;
  user_id: string | null;
  via_token_name: string | null;
  via_agent_id: string | null;
  created_at: string;
  /** A comment's reply target as it stands now: the target is fixed, but may be deleted. */
  reply_to_id: string | null;
  /** The agent who wrote that target, as a merge of agents leaves it. */
  reply_to_agent_id: string | null;
} & (
  | { source: 'task'; kind: ActivityKind; fields: ActivityChange[] }
  | {
      source: 'comment';
      kind: 'created' | 'updated' | 'deleted';
      fields: [CommentBody | null, CommentBody | null];
    }
  | {
      source: 'structure';
      kind: typeof structureActivity.$inferSelect.kind;
      entity_type: typeof structureActivity.$inferSelect.entityType;
      fields: HistoryField[];
    }
);

function taskChange(
  kind: ActivityKind,
  fields: ActivityChange[],
): Pick<Change, 'kind' | 'changes'> {
  const changed = fields.filter((field) => field.applied && field.previous !== field.requested);
  const trash = changed.find((field) => field.field === 'trashed');
  const moved = changed.some((field) =>
    ['statusId', 'position', 'parentId', 'priority'].includes(field.field),
  );
  return {
    kind:
      kind === 'created'
        ? kind
        : trash
          ? trash.requested
            ? 'trashed'
            : 'restored'
          : moved
            ? 'moved'
            : 'updated',
    changes: fields.map(
      ({ field, previous, requested, applied, tagId, relationId, relation, reason }) => ({
        field,
        before: previous,
        after: applied ? requested : previous,
        applied,
        ...(applied ? {} : { requested }),
        tagId,
        relationId,
        relation,
        reason,
      }),
    ),
  };
}

function formatChange(
  row: FeedRow,
  names: MentionNames | undefined,
  you: (mentions: readonly CommentMention[]) => boolean,
  agentId: string,
): Change {
  const after = row.source === 'comment' ? row.fields[1] : null;
  const mentions = after ? commentMentions(after, names) : [];
  const detail =
    row.source === 'task'
      ? taskChange(row.kind, row.fields)
      : row.source === 'comment'
        ? {
            kind: row.kind,
            changes: [
              {
                field: 'body',
                before: row.fields[0] === null ? null : blocksToMarkdown(row.fields[0], names),
                after: row.fields[1] === null ? null : blocksToMarkdown(row.fields[1], names),
              },
            ],
          }
        : { kind: row.kind, changes: row.fields };

  return {
    ...detail,
    id: row.id,
    type: row.source === 'structure' ? row.entity_type : row.source,
    entity: {
      id: row.entity_id,
      projectId: row.project_id,
      projectKey: row.project_key,
      taskId: row.task_id,
      taskKey:
        row.project_key && row.task_number !== null
          ? `${row.project_key}-${row.task_number}`
          : null,
      taskTitle: row.task_title,
    },
    actor: { userId: row.user_id, viaToken: row.via_token_name },
    ...(after
      ? {
          comment: {
            replyToId: row.reply_to_id,
            mentions,
            mentionsYou: you(mentions),
            repliesToYou: row.reply_to_agent_id === agentId && row.via_agent_id !== agentId,
          },
        }
      : {}),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

const MENTION_PATH = '$.** ? (@.type == "link" && @.href == $href)';

/**
 * Leaves out the caller's own writes: its token's, or on a token several agents share
 * (THR-237), only those its token wrote as the agent the call acts as, so each agent follows
 * what the others wrote through the same token.
 */
function ownWrites(excludeTokenId: string | null, actor: McpActor) {
  if (!excludeTokenId) return sql``;
  if (!actor.sharedToken) return sql`AND a.via_token_id IS DISTINCT FROM ${excludeTokenId}::uuid`;
  return sql`AND (a.via_token_id IS DISTINCT FROM ${excludeTokenId}::uuid
    OR a.via_agent_id IS DISTINCT FROM ${actor.viaAgentId}::uuid)`;
}

function readBatch(
  tx: Transaction,
  actor: McpActor,
  excludeTokenId: string | null,
  base: FeedBoundary,
  through: string,
  last: Extract<ChangeCursor, { type: 'page' }>['last'] | undefined,
  limit: number,
  mentionedOnly: boolean,
) {
  const { xmax } = snapshotBounds(through);
  const lower =
    base.type === 'snapshot'
      ? sql`a.txid >= ${snapshotBounds(base.snapshot).xmin}::xid8
          AND NOT pg_visible_in_snapshot(a.txid, ${base.snapshot}::pg_snapshot)`
      : sql`a.created_at >= ${new Date(base.after).toISOString()}::timestamptz`;

  // An agent limited to some projects follows only theirs (THR-215), as its reads do.
  const scope =
    actor.projectIds === null
      ? sql``
      : actor.projectIds.length
        ? sql`AND a.project_id IN (${sql.join(
            actor.projectIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )})`
        : sql`AND false`;

  function page(
    source: FeedSource,
    table: SQL,
    projection: SQL,
    joins: SQL = sql``,
    extra = sql``,
  ) {
    // Index each source by workspace and transaction before merging the small pages.
    // Source breaks ties if two independently assigned IDs happen to coincide.
    const after = last
      ? sql`AND (a.txid, a.feed_order, a.id) ${source > last.source ? sql`>=` : sql`>`}
               (${last.txid}::xid8, ${last.order}::bigint, ${last.id}::uuid)`
      : sql``;
    return sql`(
      SELECT a.id, ${source}::text AS source, a.txid, a.feed_order, a.project_id, a.user_id,
             a.via_token_name, a.via_agent_id, a.created_at, a.kind, ${projection}
      FROM ${table} a ${joins}
      WHERE a.workspace_id = ${actor.workspaceId}::uuid
        AND a.workspace_id IN (${memberWorkspaces(tx, actor.userId, actor.workspaceId)})
        AND a.txid < ${xmax}::xid8
        AND pg_visible_in_snapshot(a.txid, ${through}::pg_snapshot)
        AND ${lower} ${after} ${extra} ${scope}
        ${ownWrites(excludeTokenId, actor)}
      ORDER BY a.txid, a.feed_order, a.id LIMIT ${limit}
    )`;
  }

  const taskJoins = sql`
    JOIN tasks t ON t.id = a.task_id AND t.workspace_id = a.workspace_id
    JOIN projects p ON p.id = a.project_id AND p.workspace_id = a.workspace_id
  `;
  const taskMetadata = sql`a.task_id, p.key AS project_key, t.title AS task_title, t.number AS task_number`;
  const taskFields = sql`a.changes || CASE WHEN a.feed_position IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(a.feed_position) END`;
  const task = page(
    'task',
    sql`task_activity`,
    sql`
    a.task_id AS entity_id, 'task'::text AS entity_type, ${taskFields} AS fields, ${taskMetadata},
    NULL::uuid AS reply_to_id, NULL::uuid AS reply_to_agent_id
  `,
    taskJoins,
    sql`AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(${taskFields}) AS field
      WHERE field->>'applied' = 'false' OR field->'previous' IS DISTINCT FROM field->'requested'
    )`,
  );
  const comment = page(
    'comment',
    sql`comment_activity`,
    sql`
    a.comment_id AS entity_id, 'comment'::text AS entity_type,
    jsonb_build_array(a.before_body, a.after_body) AS fields, ${taskMetadata},
    c.reply_to_id, r.via_agent_id AS reply_to_agent_id
  `,
    sql`${taskJoins}
      LEFT JOIN comments c ON c.id = a.comment_id AND c.workspace_id = a.workspace_id
      LEFT JOIN comments r ON r.id = c.reply_to_id AND r.workspace_id = a.workspace_id`,
    // The comment after the change holds a mention link to the agent, wherever it lies in the
    // body, as `commentMentions` reads it for `mentionsYou`. Or someone else wrote it in reply
    // to the agent's comment (THR-251, `repliesToYou`), which only its creation counts as, as a
    // mention webhook is woken. The reply is read as it stands: once either comment is
    // deleted, it no longer reads as a reply to the agent.
    mentionedOnly
      ? sql`AND (jsonb_path_exists(a.after_body, ${MENTION_PATH}::jsonpath,
            jsonb_build_object('href', ${mentionHref({ kind: 'agent', id: actor.viaAgentId })}::text))
          OR (a.kind = 'created' AND r.via_agent_id = ${actor.viaAgentId}::uuid
            AND a.via_agent_id IS DISTINCT FROM ${actor.viaAgentId}::uuid))`
      : sql``,
  );
  const structure = page(
    'structure',
    sql`structure_activity`,
    sql`
    a.entity_id, a.entity_type, a.changes AS fields,
    NULL::uuid AS task_id, a.project_key, NULL::text AS task_title, NULL::integer AS task_number,
    NULL::uuid AS reply_to_id, NULL::uuid AS reply_to_agent_id
  `,
  );
  // A mentions-only read pages through comments alone. Its cursors still pass every other
  // change, since each page and the final checkpoint are positions in the whole feed.
  const sources = mentionedOnly
    ? comment
    : sql`${task} UNION ALL ${comment} UNION ALL ${structure}`;
  return tx.execute<FeedRow>(sql`
    SELECT * FROM (${sources}) AS batch
    ORDER BY batch.txid, batch.feed_order, batch.id, batch.source COLLATE "C" LIMIT ${limit}
  `);
}

export function listChanges(actor: McpActor, input: McpInput<'list_changes'>): Promise<Output> {
  return db.transaction(
    async (tx) => {
      const [state] = await tx.execute<{ snapshot: string; generation: string }>(sql`
      SELECT pg_current_snapshot()::text AS snapshot, generation
      FROM change_feed_generation WHERE id
    `);
      if (!state) throw new Error('Change feed generation is missing');
      const scope = {
        generation: state.generation,
        workspaceId: actor.workspaceId,
      };
      const excludeTokenId = input.includeOwn ? null : actor.tokenId;
      const { mentionedOnly } = input;
      const agentId = actor.sharedToken ? actor.viaAgentId : undefined;
      const checkpoint = (snapshot: string) =>
        encodeChangeCursor({ ...scope, type: 'snapshot', snapshot });
      if (input.since === undefined)
        return { changes: [], cursor: checkpoint(state.snapshot), hasMore: false };

      let base: FeedBoundary;
      let paging: Extract<ChangeCursor, { type: 'page' }> | undefined;
      if (typeof input.since === 'string') {
        const cursor = parseChangeCursor(input.since);
        if (
          !cursor ||
          cursor.generation !== scope.generation ||
          cursor.workspaceId !== scope.workspaceId ||
          (cursor.type === 'page' &&
            (cursor.excludeTokenId !== excludeTokenId ||
              (cursor.mentionedOnly ?? false) !== mentionedOnly ||
              cursor.agentId !== agentId)) ||
          !cursorFitsSnapshot(cursor, state.snapshot)
        ) {
          throw new InvalidChangeCursor(checkpoint(state.snapshot));
        }
        if (cursor.type === 'page') paging = cursor;
        base =
          cursor.type === 'page' ? cursor.base : { type: 'snapshot', snapshot: cursor.snapshot };
      } else {
        base = { type: 'time', after: input.since.after };
      }
      const through = paging?.through ?? state.snapshot;
      const rows = await readBatch(
        tx,
        actor,
        excludeTokenId,
        base,
        through,
        paging?.last,
        input.limit + 1,
        mentionedOnly,
      );
      const page = rows.slice(0, input.limit);
      // Mentions are named as the workspace's participants are now, read once per page.
      const bodies = page.flatMap((row) =>
        row.source === 'comment' ? row.fields.filter((body) => body !== null) : [],
      );
      const { names } = await mentionsIn(tx, actor.workspaceId, bodies);
      const you = mentionsYou(actor);
      const changes = page.map((row) => formatChange(row, names, you, actor.viaAgentId));
      if (rows.length <= input.limit)
        return { changes, cursor: checkpoint(through), hasMore: false };

      const { txid, feed_order, id, source } = rows[input.limit - 1]!;
      return {
        changes,
        cursor: encodeChangeCursor({
          ...scope,
          type: 'page',
          excludeTokenId,
          ...(mentionedOnly ? { mentionedOnly } : {}),
          ...(agentId ? { agentId } : {}),
          base,
          through,
          last: { txid, order: feed_order, id, source },
        }),
        hasMore: true,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

import { SYNCED_ACTIVITY_KINDS } from '@throw/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../context';
import { env } from '../env';
import { requireUser } from '../lib/requireUser';

/** The workspaces the signed-in user belongs to, as a subquery on `$1`, their id. */
const MEMBER_WORKSPACES = 'SELECT workspace_id FROM workspace_members WHERE user_id = $1';

/**
 * What clients may sync: an explicit column list per table, and the filter that keeps a
 * shape to rows in the user's workspaces. Server-only columns stay out.
 */
export const SHAPES: Record<string, { table: string; columns: string[]; where: string }> = {
  notifications: {
    table: 'task_notifications',
    columns: [
      'user_id',
      'task_id',
      'workspace_id',
      'project_id',
      'last_event_at',
      'read_at',
      'event_count',
      'kinds',
      'has_mention',
      'latest_kind',
      'latest_actor',
      'latest_summary',
    ],
    where: 'user_id = $1',
  },
  reminders: {
    table: 'reminders',
    columns: [
      'user_id',
      'task_id',
      'workspace_id',
      'kind',
      'starts_at',
      'next_at',
      'time_zone',
      'recurrence',
      'snoozed_until',
      'last_fired_at',
    ],
    // The membership FK deletes these private rows when their owner leaves the workspace.
    where: 'user_id = $1',
  },
  // How far the user has read each task's comments (THR-240): private, as reminders are.
  'comment-reads': {
    table: 'task_comment_reads',
    columns: ['user_id', 'task_id', 'workspace_id', 'read_at'],
    where: 'user_id = $1',
  },
  workspaces: {
    table: 'workspaces',
    columns: ['id', 'name', 'position', 'instructions'],
    where: `id IN (${MEMBER_WORKSPACES})`,
  },
  projects: {
    table: 'projects',
    // Not `task_counter`: numbers are the server's to hand out.
    columns: [
      'id',
      'workspace_id',
      'name',
      'color',
      'icon',
      'position',
      'key',
      'priority_names',
      'instructions',
      'deleted_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // Uploaded project icons, small enough to sync whole so they show offline (THR-189).
  'project-icons': {
    table: 'project_icons',
    columns: ['project_id', 'workspace_id', 'hash', 'content_type', 'data'],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  statuses: {
    table: 'statuses',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'name',
      'category',
      'position',
      'is_default',
      'color',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  tags: {
    table: 'tags',
    columns: ['id', 'workspace_id', 'project_id', 'name', 'parent_id', 'icon', 'color', 'position'],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  'task-tags': {
    table: 'task_tags',
    columns: ['task_id', 'tag_id', 'workspace_id', 'project_id'],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // Links between those tasks, across projects of one workspace.
  'github-releases': {
    table: 'github_releases',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'repo',
      'tag_name',
      'name',
      'url',
      'target_commitish',
      'source',
      'is_draft',
      'is_prerelease',
      'published_at',
      'created_at',
      'updated_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  'task-github-releases': {
    table: 'task_github_releases',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'release_id',
      'matched_by',
      'created_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  'task-github-links': {
    table: 'task_github_links',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'repo',
      'kind',
      'number',
      'url',
      'title',
      'state',
      'review_decision',
      'checks_summary',
      'branch',
      'merge_commit_sha',
      'merged_at',
      'created_at',
      'updated_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  'task-relations': {
    table: 'task_relations',
    columns: ['id', 'workspace_id', 'source_task_id', 'target_task_id', 'kind', 'created_at'],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // Every task the user can reach, in the trash and closed ones included, so both can be
  // shown offline.
  tasks: {
    table: 'tasks',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'number',
      'title',
      'description',
      'description_version',
      'status_id',
      'priority',
      'size',
      'position',
      'parent_id',
      'primary_tag_id',
      'closed_at',
      'deleted_at',
      'created_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // The log of every task above, so a task's timeline reads offline. Entries that only record
  // a reorder's change id stay on the server.
  task_activity: {
    table: 'task_activity',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'user_id',
      'via_token_name',
      'via_agent_id',
      'kind',
      'changes',
      'created_at',
    ],
    where: `kind IN (${SYNCED_ACTIVITY_KINDS.map((kind) => `'${kind}'`).join(', ')}) AND workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  comments: {
    table: 'comments',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'user_id',
      'via_token_name',
      'via_agent_id',
      'reply_to_id',
      'body',
      'created_at',
      'edited_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // The files on those tasks and comments (ADR 0025); their bytes are read separately. A removed
  // one leaves the shape, and its tombstone stays on the server.
  attachments: {
    table: 'attachments',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'comment_id',
      'user_id',
      'name',
      'mime_type',
      'kind',
      'size',
      'status',
      'width',
      'height',
      'duration_ms',
      'frame_rate',
      'has_preview',
      'created_at',
    ],
    where: `deleted_at IS NULL AND workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // Who reacted to those comments with what. The token id stays on the server.
  'comment-reactions': {
    table: 'comment_reactions',
    columns: [
      'id',
      'workspace_id',
      'project_id',
      'task_id',
      'comment_id',
      'user_id',
      'via_token_name',
      'via_agent_id',
      'emoji',
      'created_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
  // What the server found at the web links in those tasks' text (ADR 0020).
  'link-previews': {
    table: 'link_previews',
    columns: [
      'workspace_id',
      'url',
      'status',
      'title',
      'description',
      'site_name',
      'image_hash',
      'image_width',
      'image_height',
      'icon_hash',
      'hue',
      'fetched_at',
    ],
    where: `workspace_id IN (${MEMBER_WORKSPACES})`,
  },
};

/**
 * What a client may ask of its shape: where to resume it and how to wait for changes.
 * Electric's other parameters choose rows (`where`, `subset__*`), which is the server's call.
 */
const CLIENT_PARAMS = [
  'offset',
  'handle',
  'cursor',
  'live',
  'live_sse',
  'experimental_live_sse',
  'expired_handle',
  'log',
  'cache-buster',
];

const opening = new Map<string, Promise<unknown>>();

/**
 * Runs `open` once earlier calls with the same key are done. Electric can miss a request that
 * reaches a shape another request is still building: it leaves it waiting for the snapshot to
 * start and answers 500 after 45 s.
 */
export async function openInTurn<T>(key: string, open: () => Promise<T>) {
  const earlier = opening.get(key);
  const turn = earlier ? earlier.then(open, open) : open();
  opening.set(key, turn);
  try {
    return await turn;
  } finally {
    if (opening.get(key) === turn) opening.delete(key);
  }
}

/** What a pooled keep-alive socket that Electric already closed fails with. */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET']);

function isStaleSocket(error: unknown) {
  // undici's `fetch failed` keeps the socket's error in its cause, sometimes one level down.
  for (let cause = error, depth = 0; cause instanceof Error && depth < 4; depth++) {
    if ('code' in cause && STALE_SOCKET_CODES.has(String(cause.code))) return true;
    cause = cause.cause;
  }
  return false;
}

/**
 * Reads a shape from Electric, once more if the pooled connection it went out on had been
 * closed. Electric closes idle keep-alive sockets on its own schedule, and a read sent as it
 * does fails at once (THR-262). A shape read is an idempotent GET, so it is safe to send again.
 * The broken socket leaves undici's pool, and one whose close is still in flight is all that
 * could fail the second read the same way.
 */
export async function fetchShape(url: URL, fetcher: typeof fetch = fetch) {
  try {
    return await fetcher(url);
  } catch (error) {
    if (!isStaleSocket(error)) throw error;
    return fetcher(url);
  }
}

/**
 * Auth proxy in front of Electric. Clients never talk to Electric directly;
 * the server decides which table and rows each user can sync.
 */
export const shapeRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    await next();
    // Electric answers as if for a CDN, and a browser would keep its responses too. A reload
    // then restarts the shape from a snapshot cached days ago, which counts as caught up until
    // the log replays, so the app shows old rows as current. They are one user's rows besides.
    // Devices keep their own copy (ADR 0002); the HTTP cache adds nothing.
    c.res.headers.set('cache-control', 'no-store');
    // For a cache in front of the server that is set to ignore `no-store`.
    c.res.headers.set('vary', 'cookie, authorization');
  })
  .use(requireUser)
  .get('/:shape', async (c) => {
    const name = c.req.param('shape');
    const shape = Object.hasOwn(SHAPES, name) ? SHAPES[name] : null;
    if (!shape) return c.json({ error: 'Shape not found' }, 404);
    const user = c.get('user')!;
    const incoming = new URL(c.req.url);
    const upstream = new URL('/v1/shape', env.ELECTRIC_URL);

    for (const [key, value] of incoming.searchParams) {
      if (CLIENT_PARAMS.includes(key)) upstream.searchParams.set(key, value);
    }
    upstream.searchParams.set('table', shape.table);
    upstream.searchParams.set('columns', shape.columns.join(','));
    upstream.searchParams.set('where', shape.where);
    upstream.searchParams.set('params[1]', user.id);
    if (env.ELECTRIC_SECRET) upstream.searchParams.set('secret', env.ELECTRIC_SECRET);

    // Only a read from the start can build a shape, for the first of the user's devices and
    // tabs to open it.
    const response = await (upstream.searchParams.get('offset') === '-1'
      ? openInTurn(`${user.id}/${name}`, () => fetchShape(upstream))
      : fetchShape(upstream));
    // Electric refuses the server, not the user, whose device would take its 401 for the end of the
    // session.
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      console.error(
        `Electric refused the server with ${response.status}. Is ELECTRIC_SECRET its own?`,
      );
      return c.json({ error: 'The server cannot read from Electric' }, 502);
    }
    const headers = new Headers(response.headers);
    // fetch already decoded the body, so these no longer describe it.
    headers.delete('content-encoding');
    headers.delete('content-length');
    return new Response(response.body, { status: response.status, headers });
  });

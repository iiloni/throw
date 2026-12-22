import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  createMcpTokenResponseSchema,
  type Priority,
} from '@throw/shared';
import { and, asc, sql as drizzleSql, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { db, sql } from '../db/client';
import { projects, statuses, tasks, user, workspaces } from '../db/schema';
import { env } from '../env';
import { memberWorkspaces } from '../lib/workspaces';
import { publicUrl } from '../mcp/boundary';

// Makes unread Activity on a dev stack: one of the account's agents comments on open tasks and
// changes their priority over MCP, as a real agent would, so the server writes the
// notifications itself. The agent is the account's own, which Activity counts as someone else.

const usage =
  'Usage: activity-sim [--tasks N] [--project KEY] [--workspace NAME] [--agent NAME] [--mention] [--comment-only] [--email EMAIL --password PASSWORD]. See ./scripts/dev.sh help.';

const COMMENTS = [
  'Picked this up. The first pass is in; I will tidy the edges next.',
  'I could not reproduce this on a fresh account. Is there a step missing?',
  'This touches the sync path, so I would like a second look before it lands.',
  'Done on my side. The remaining question is in the description.',
  'Blocked on the migration for now; I will come back to it after.',
  'Left two notes in the description. Neither is urgent.',
];

const pick = <T>(items: readonly T[]) => items[Math.floor(Math.random() * items.length)]!;

async function signIn(base: URL, email: string, password: string) {
  const response = await fetch(new URL('/api/auth/sign-in/email', base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: new URL(env.BETTER_AUTH_URL).origin },
    body: JSON.stringify({ email, password }),
  });
  const token = response.headers.get('set-auth-token');
  if (!response.ok || !token)
    throw new Error(`Could not sign in as ${email} (${response.status}): ${await response.text()}`);
  return {
    Authorization: `Bearer ${token}`,
    [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION),
  };
}

async function targets(
  email: string,
  options: { workspace?: string; project?: string; count: number },
) {
  const [account] = await db
    .select({ id: user.id, name: user.name })
    .from(user)
    .where(eq(user.email, email));
  if (!account) throw new Error(`No account for ${email}. Run ./scripts/dev.sh seed first.`);
  const [workspace] = await db
    .select({ id: workspaces.id, name: workspaces.name })
    .from(workspaces)
    .where(
      and(
        inArray(workspaces.id, memberWorkspaces(db, account.id)),
        options.workspace ? eq(workspaces.name, options.workspace) : undefined,
      ),
    )
    .orderBy(asc(workspaces.position))
    .limit(1);
  if (!workspace)
    throw new Error(
      options.workspace ? `No workspace named ${options.workspace}.` : 'No workspace.',
    );
  const open = await db
    .select({ key: projects.key, number: tasks.number, priority: tasks.priority })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .innerJoin(statuses, eq(statuses.id, tasks.statusId))
    .where(
      and(
        eq(projects.workspaceId, workspace.id),
        isNull(projects.deletedAt),
        isNull(tasks.deletedAt),
        notInArray(statuses.category, ['done', 'cancelled']),
        options.project ? eq(projects.key, options.project.toUpperCase()) : undefined,
      ),
    )
    .orderBy(drizzleSql`random()`)
    .limit(options.count);
  if (!open.length)
    throw new Error(
      `No open tasks in ${workspace.name}${options.project ? ` under ${options.project}` : ''}.`,
    );
  return { account, workspace, tasks: open };
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} failed: ${JSON.stringify(result.content)}`);
}

try {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      tasks: { type: 'string', default: '3' },
      project: { type: 'string' },
      workspace: { type: 'string' },
      agent: { type: 'string', default: 'Dev agent' },
      mention: { type: 'boolean', default: false },
      'comment-only': { type: 'boolean', default: false },
      email: { type: 'string', default: 'admin@example.com' },
      password: { type: 'string', default: 'adminadmin' },
      url: { type: 'string' },
    },
  });
  const count = Number(values.tasks);
  if (positionals.length || !Number.isInteger(count) || count < 1 || count > 50)
    throw new Error(usage);
  // Compose exec targets this checkout, including when its public hostname is unreachable inside Docker.
  const base = new URL(values.url ?? `http://127.0.0.1:${env.PORT}`);
  const found = await targets(values.email, {
    workspace: values.workspace,
    project: values.project,
    count,
  });
  const headers = await signIn(base, values.email, values.password);
  const created = await fetch(new URL('/api/mcp-tokens', base), {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      workspaceId: found.workspace.id,
      name: 'Activity sim',
      agent: { name: values.agent },
    }),
  });
  if (created.status !== 201)
    throw new Error(`Could not make a token (${created.status}): ${await created.text()}`);
  const { token, metadata } = createMcpTokenResponseSchema.parse(await created.json());
  const client = new Client({ name: 'Throw activity sim', version: '1.0.0' });
  try {
    await client.connect(
      // MCP answers only its public host, which a request to the local port cannot claim.
      new StreamableHTTPClientTransport(new URL('/api/mcp', values.url ?? publicUrl), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    for (const task of found.tasks) {
      const key = `${task.key}-${task.number}`;
      const comment = pick(COMMENTS);
      const body =
        values.mention && found.account.name ? `@${found.account.name} ${comment}` : comment;
      await call(client, 'add_comment', { task: key, body });
      if (!values['comment-only']) {
        const after: Priority = task.priority === 2 ? 3 : 2;
        await call(client, 'update_task', {
          task: key,
          changes: { priority: { before: task.priority, after } },
        });
      }
      console.log(
        `${key}: ${values['comment-only'] ? 'commented' : 'commented and changed its priority'}`,
      );
    }
  } finally {
    await client.close().catch(() => {});
    // The agent stays, with its name on what it wrote; its token was only for this run.
    await fetch(new URL(`/api/mcp-tokens/${metadata.id}`, base), {
      method: 'DELETE',
      headers,
    });
  }
  console.log(
    `${values.agent} touched ${found.tasks.length} task${found.tasks.length === 1 ? '' : 's'} in ${found.workspace.name} as ${values.email}'s agent.`,
  );
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sql.end();
}

import { type linkGithubRequestSchema, parseGithubLink, sameGithubRepository } from '@throw/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Db, db, type Transaction } from '../db/client';
import {
  githubConnections,
  taskGithubLinks as links,
  projectGithubConnections,
  projects,
  tasks,
} from '../db/schema';
import type { McpActor } from '../lib/mcpCredential';
import { isPgError, PG_UNIQUE_VIOLATION } from '../lib/pgError';
import { currentTxid } from '../lib/txid';
import { memberWorkspaces } from '../lib/workspaces';
import type { WriteActor } from '../lib/writeActor';
import { inScope } from '../mcp/grant';
import { decryptSecret } from '../webhooks/signing';
import { GithubApi } from './api';
import { githubSecretKey } from './config';
import { activeTask, publicLink, recordLink, taskFields } from './linkData';
import { itemMetadata, itemSchema, pullRequestSchema, writeLink } from './linkEvents';

const visible = (tx: Db | Transaction, actor: WriteActor, taskId: string) =>
  and(
    eq(tasks.id, taskId),
    inArray(tasks.workspaceId, memberWorkspaces(tx, actor.userId, actor.workspaceId)),
  );
export class LinkError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 400,
  ) {
    super(message);
  }
}

type LinkActor = Extract<WriteActor, { workspaceId?: never }> | McpActor;
type Item = NonNullable<ReturnType<typeof parseGithubLink>>;

const connectionFields = {
  id: githubConnections.id,
  repo: githubConnections.repository,
  enabled: githubConnections.enabled,
  encryptedToken: githubConnections.encryptedToken,
  boundAt: projectGithubConnections.createdAt,
};
const matching = (item: Item) =>
  and(eq(links.repo, item.repo), eq(links.kind, item.kind), eq(links.number, item.number));
const eligible = (tx: Db | Transaction, actor: LinkActor, taskId: string) =>
  and(
    visible(tx, actor, taskId),
    eq(projects.workspaceId, tasks.workspaceId),
    actor.workspaceId ? inScope(actor, tasks.projectId) : undefined,
    activeTask(tx),
  );

const singlePull = pullRequestSchema.extend({
  base: z.object({ repo: z.object({ full_name: z.string() }) }).optional(),
});
// GitHub tells a pull request through the issues API too, marked by `pull_request`.
const singleIssue = itemSchema.extend({
  pull_request: z.unknown().optional(),
  repository_url: z.string().optional(),
});

/** What GitHub says of the item now, or null when it cannot say. */
async function itemSnapshot(api: GithubApi, repo: string, item: Item) {
  if (item.kind === 'pr') {
    const pull = singlePull.safeParse(await api.pull(item.number)).data;
    return pull &&
      pull.number === item.number &&
      (!pull.base || sameGithubRepository(pull.base.repo.full_name, repo))
      ? itemMetadata(pull, pull)
      : null;
  }
  // Needs the token's Issues: Read, which is optional: without it the link keeps its defaults.
  const issue = singleIssue.safeParse(await api.issue(item.number).catch(() => null)).data;
  return issue &&
    issue.number === item.number &&
    issue.pull_request === undefined &&
    (!issue.repository_url ||
      issue.repository_url.toLowerCase() === `https://api.github.com/repos/${repo.toLowerCase()}`)
    ? itemMetadata(issue)
    : null;
}

/** Read only the bound repository, before taking any locks. A retry can refresh a placeholder. */
async function readItem(actor: LinkActor, taskId: string, item: Item) {
  const [connection] = await db
    .select({ ...connectionFields, projectId: tasks.projectId, linkId: links.id })
    .from(tasks)
    .innerJoin(projects, eq(tasks.projectId, projects.id))
    .innerJoin(projectGithubConnections, eq(projectGithubConnections.projectId, tasks.projectId))
    .innerJoin(githubConnections, eq(githubConnections.id, projectGithubConnections.connectionId))
    .leftJoin(
      links,
      and(
        eq(links.workspaceId, tasks.workspaceId),
        eq(links.projectId, tasks.projectId),
        eq(links.taskId, tasks.id),
        matching(item),
      ),
    )
    .where(
      and(
        eligible(db, actor, taskId),
        eq(githubConnections.enabled, true),
        eq(githubConnections.authMode, 'token'),
        sql`lower(${githubConnections.repository}) = ${item.repo}`,
      ),
    );
  if (!connection?.encryptedToken || !sameGithubRepository(connection.repo, item.repo)) return null;
  const token = decryptSecret(connection.encryptedToken, githubSecretKey);
  if (!token) return null;
  const api = new GithubApi(connection.repo, token, AbortSignal.timeout(5000));
  return { connection, metadata: await itemSnapshot(api, connection.repo, item) };
}

export async function addGithubLink(
  actor: LinkActor,
  taskId: string,
  input: z.infer<typeof linkGithubRequestSchema>,
) {
  const item = parseGithubLink(input.url);
  if (!item) throw new LinkError('Invalid GitHub URL', 400);
  if (item.kind === 'issue' && (input.state === 'draft' || input.state === 'merged'))
    throw new LinkError('An issue must be open or closed', 400);
  const snapshot = await readItem(actor, taskId, item);
  return db.transaction(async (tx) => {
    const find = () =>
      tx
        .select(taskFields)
        .from(tasks)
        .innerJoin(projects, eq(tasks.projectId, projects.id))
        .where(eligible(tx, actor, taskId));
    // The project, the connection and then the task, as a delivery takes them. Purging a project
    // holds it before reaching the others.
    const [found] = await find().for('share', { of: projects });
    if (!found) throw new LinkError('Task not found', 404);
    // Any repository the project follows will do, while its connection is on.
    const [connection] = await tx
      .select(connectionFields)
      .from(githubConnections)
      .innerJoin(
        projectGithubConnections,
        eq(projectGithubConnections.connectionId, githubConnections.id),
      )
      .where(
        and(
          eq(projectGithubConnections.projectId, found.projectId),
          sql`lower(${githubConnections.repository}) = ${item.repo}`,
        ),
      )
      .for('no key update', { of: [githubConnections, projectGithubConnections] });
    if (!connection?.enabled || !sameGithubRepository(connection.repo, item.repo))
      throw new LinkError('The link must belong to a repository the project follows', 409);
    const before = snapshot?.connection;
    if (
      before &&
      (before.projectId !== found.projectId ||
        before.id !== connection.id ||
        before.encryptedToken !== connection.encryptedToken ||
        before.boundAt.getTime() !== connection.boundAt.getTime())
    )
      throw new LinkError('The GitHub connection changed. Try linking again.', 409);
    const [task] = await find().for('share', { of: tasks });
    if (!task) throw new LinkError('Task not found', 404);
    const known = await tx
      .select()
      .from(links)
      .where(
        and(
          inArray(links.workspaceId, memberWorkspaces(tx, actor.userId, task.workspaceId)),
          eq(links.projectId, task.projectId),
          matching(item),
        ),
      )
      .orderBy(sql`${links.sourceUpdatedAt} DESC NULLS LAST`)
      .for('update');
    const existing = known.find((link) => link.taskId === taskId);
    if (before?.linkId && before.linkId !== existing?.id)
      throw new LinkError('The GitHub link changed. Try linking again.', 409);
    const source = known[0];
    // Deliveries and other attachments can finish while GitHub is answering. Prefer stored
    // data on a tie. Only a successful lookup can refresh an existing link.
    const fetched = snapshot?.metadata;
    const metadata =
      fetched && (!source?.sourceUpdatedAt || fetched.sourceUpdatedAt > source.sourceUpdatedAt)
        ? fetched
        : {
            title: source?.title ?? input.title ?? `${item.repo}#${item.number}`,
            state: source?.state ?? input.state ?? 'open',
            sourceUpdatedAt: source?.sourceUpdatedAt ?? null,
            headSha: source?.headSha ?? null,
            branch: source?.branch ?? null,
            mergeCommitSha: source?.mergeCommitSha ?? null,
            mergedAt: source?.mergedAt ?? null,
            ruleState: existing ? existing.ruleState : (source?.ruleState ?? null),
          };
    if (
      existing &&
      (!fetched ||
        !metadata.sourceUpdatedAt ||
        (existing.sourceUpdatedAt && existing.sourceUpdatedAt >= metadata.sourceUpdatedAt))
    )
      return { link: publicLink(existing), txid: null };
    const row = await writeLink(
      tx,
      { connectionId: connection.id, ...item, metadata, known: source },
      task,
      existing ?? null,
    ).catch((error: unknown) => {
      // The unique index spans workspaces. Never return a conflicting row outside this one.
      if (isPgError(error, PG_UNIQUE_VIOLATION, 'task_github_links_item'))
        throw new LinkError('This GitHub link conflicts with an existing link.', 409);
      throw error;
    });
    if (!existing) await recordLink(tx, task, row, null, row.state, actor);
    return { link: publicLink(row), txid: await currentTxid(tx) };
  });
}
export async function removeGithubLink(actor: WriteActor, taskId: string, linkId: string) {
  return db.transaction(async (tx) => {
    const [task] = await tx
      .select(taskFields)
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(visible(tx, actor, taskId));
    if (!task) throw new LinkError('Task not found', 404);
    const [row] = await tx
      .delete(links)
      .where(
        and(
          eq(links.id, linkId),
          eq(links.taskId, taskId),
          eq(links.workspaceId, task.workspaceId),
        ),
      )
      .returning();
    if (!row) return { txid: null };
    await recordLink(tx, task, row, row.state, null, actor);
    return { txid: await currentTxid(tx) };
  });
}

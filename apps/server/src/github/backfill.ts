import type { GithubBackfillResult } from '@throw/shared';
import { and, asc, eq, inArray, isNotNull, isNull, notExists, or, type SQL } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import { db, type Transaction } from '../db/client';
import {
  taskGithubReleases as bindings,
  githubConnections,
  taskGithubLinks as links,
  projectGithubConnections,
  projects,
  githubReleases as releases,
  tasks,
} from '../db/schema';
import { memberWorkspaces } from '../lib/workspaces';
import { decryptSecret } from '../webhooks/signing';
import { GithubApi } from './api';
import { githubSecretKey } from './config';
import { activeTask, type LinkRow, taskFields } from './linkData';
import { itemMetadata, pullRequestSchema, taskNumbers, writeLink } from './linkEvents';
import { type PlannedBinding, planBindings } from './releasePlan';
import { releaseUrl } from './releases';

/** Reading stops here, well inside the 100 seconds a proxy such as Cloudflare's waits. */
const DEADLINE_MS = 60_000;
const PULL_PAGES = 5;
const RELEASE_PAGES = 3;
/** Pull requests written per transaction, so a delivery waits for a batch and not the run. */
const BATCH = 50;

export class BackfillError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
  ) {
    super(message);
  }
}

/** A connection as one project follows it. */
type Connection = typeof githubConnections.$inferSelect & { projectId: string; projectKey: string };
type Pull = z.infer<typeof pullRequestSchema>;

const releaseSchema = z.object({
  tag_name: z.string().min(1),
  name: z.string().nullish(),
  target_commitish: z.string().nullish(),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.iso.datetime().nullish(),
});
type Release = z.infer<typeof releaseSchema>;

/**
 * Bindings (`project:connection`) importing now. A server is one process; runs across two would
 * only repeat work.
 */
const running = new Set<string>();

async function readyConnection(userId: string, projectId: string, connectionId?: string) {
  const [project] = await db
    .select({ key: projects.key })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
        inArray(projects.workspaceId, memberWorkspaces(db, userId)),
      ),
    );
  if (!project) throw new BackfillError('Project not found', 404);
  // The repository named, or the one the project followed first.
  const [bound] = await db
    .select({ row: githubConnections })
    .from(projectGithubConnections)
    .innerJoin(githubConnections, eq(githubConnections.id, projectGithubConnections.connectionId))
    .where(
      and(
        eq(projectGithubConnections.projectId, projectId),
        connectionId ? eq(projectGithubConnections.connectionId, connectionId) : undefined,
      ),
    )
    .orderBy(asc(projectGithubConnections.createdAt), asc(projectGithubConnections.connectionId))
    .limit(1);
  const row = bound?.row;
  if (!row)
    throw connectionId
      ? new BackfillError('The project does not follow this repository.', 404)
      : new BackfillError('Connect the project to GitHub first.', 422);
  if (!row.encryptedToken)
    throw new BackfillError('Importing history needs an access token on the connection.', 422);
  if (!row.enabled) throw new BackfillError('The GitHub connection is off.', 409);
  const token = decryptSecret(row.encryptedToken, githubSecretKey);
  if (!token)
    throw new BackfillError('The stored access token cannot be read. Paste it again.', 422);
  return { connection: { ...row, projectId, projectKey: project.key }, token };
}

/**
 * Runs one batch of writes while holding the project and then the connection, as deliveries
 * do, so the two take turns. Refused once the connection is not the one GitHub was read for,
 * or the project no longer follows it.
 */
function whileConnected<T>(connection: Connection, write: (tx: Transaction) => Promise<T>) {
  return db.transaction(async (tx) => {
    // The project first, as a delivery takes it.
    const [project] = await tx
      .select({ key: projects.key })
      .from(projects)
      .where(and(eq(projects.id, connection.projectId), isNull(projects.deletedAt)))
      .for('share');
    const [current] = await tx
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.id, connection.id))
      .for('no key update');
    const [following] = await tx
      .select({ id: projectGithubConnections.connectionId })
      .from(projectGithubConnections)
      .where(
        and(
          eq(projectGithubConnections.projectId, connection.projectId),
          eq(projectGithubConnections.connectionId, connection.id),
        ),
      );
    if (
      !following ||
      project?.key !== connection.projectKey ||
      !current?.enabled ||
      current.repository !== connection.repository ||
      current.encryptedToken !== connection.encryptedToken
    )
      throw new BackfillError(
        'The GitHub connection changed during the import. Run it again.',
        409,
      );
    return write(tx);
  });
}

const same = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
const differs = <T extends object>(row: T, values: Partial<T>) =>
  (Object.keys(values) as (keyof T)[]).some((key) => !same(row[key], values[key]));

/** Links tasks and refreshes links. It moves no task, records no history and notifies no one. */
async function writePulls(tx: Transaction, connection: Connection, repo: string, pulls: Pull[]) {
  const { projectId, projectKey } = connection;
  const mentions = new Map(
    pulls.map((pull) => [
      pull.number,
      new Set(taskNumbers(projectKey, [pull.head.ref, pull.title].join(' '))),
    ]),
  );
  const active = (where: SQL | undefined) =>
    tx
      .select(taskFields)
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(and(eq(tasks.projectId, projectId), activeTask(tx), where));
  const item = and(
    eq(links.projectId, projectId),
    eq(links.repo, repo),
    eq(links.kind, 'pr'),
    inArray(links.number, [...mentions.keys()]),
  );
  // Held in id order until commit, so a task is not purged before its link is inserted.
  const rows = await active(
    or(
      inArray(tasks.number, [...new Set([...mentions.values()].flatMap((set) => [...set]))]),
      inArray(tasks.id, tx.select({ id: links.taskId }).from(links).where(item)),
    ),
  )
    .orderBy(tasks.id)
    .for('key share', { of: tasks });
  const existing = await tx
    .select()
    .from(links)
    .where(
      and(
        item,
        inArray(
          links.taskId,
          rows.map((task) => task.taskId),
        ),
      ),
    );
  let added = 0;
  let updated = 0;
  for (const pull of pulls) {
    const own = existing.filter((link) => link.number === pull.number);
    const metadata = itemMetadata(pull, pull);
    // A delivery since GitHub was read knows better.
    if (own.some((link) => link.sourceUpdatedAt && link.sourceUpdatedAt > metadata.sourceUpdatedAt))
      continue;
    const source = {
      connectionId: connection.id,
      repo,
      kind: 'pr',
      number: pull.number,
      metadata,
      known: own[0],
    } as const;
    const { sourceUpdatedAt: _order, headSha: _head, ...shown } = metadata;
    for (const task of rows) {
      const link: LinkRow | undefined = own.find((row) => row.taskId === task.taskId);
      if (!link && !mentions.get(pull.number)!.has(task.number)) continue;
      if (link && !differs<LinkRow>(link, metadata)) continue;
      await writeLink(tx, source, task, link ?? null);
      if (!link) added++;
      else if (differs<LinkRow>(link, shown)) updated++;
    }
  }
  return { added, updated };
}

async function writeReleases(
  tx: Transaction,
  connection: Connection,
  repo: string,
  found: Release[],
  readAt: Date,
) {
  const { projectId, workspaceId } = connection;
  const rows = await tx
    .select()
    .from(releases)
    .where(
      and(
        eq(releases.projectId, projectId),
        eq(releases.repo, repo),
        inArray(
          releases.tagName,
          found.map((release) => release.tag_name),
        ),
      ),
    )
    .for('update');
  const byTag = new Map(rows.map((row) => [row.tagName, row]));
  let synced = 0;
  for (const release of found) {
    const row = byTag.get(release.tag_name);
    const publishedAt =
      release.draft || !release.published_at ? null : new Date(release.published_at);
    if (row) {
      // A delivery since GitHub was read knows better.
      if (row.updatedAt > readAt) continue;
      // A draft for a tag that already shipped does not take that back.
      if (row.source !== 'release' && row.publishedAt && !publishedAt) continue;
    }
    const fields = {
      source: 'release' as const,
      // A release GitHub leaves unnamed keeps the name a member recorded.
      name: release.name || (row?.name ?? null),
      targetCommitish: release.target_commitish ?? null,
      // What the tag row goes back to if the release is deleted.
      observedTagSha:
        row?.observedTagSha ?? (row?.source === 'tag' ? row.targetCommitish : null) ?? null,
      isDraft: release.draft,
      isPrerelease: release.prerelease,
      publishedAt,
      url: releaseUrl(repo, release.tag_name),
    };
    if (row && !differs(row, fields)) continue;
    if (row) await tx.update(releases).set(fields).where(eq(releases.id, row.id));
    else
      await tx.insert(releases).values({
        ...fields,
        id: uuidv7(),
        workspaceId,
        projectId,
        repo,
        tagName: release.tag_name,
      });
    synced++;
  }
  return synced;
}

const shipped = (projectId: string, repo: string) =>
  and(
    eq(releases.projectId, projectId),
    eq(releases.repo, repo),
    eq(releases.isDraft, false),
    isNotNull(releases.publishedAt),
  );
/** Keeps tasks that no published release of the repository holds yet, whoever bound them. */
const unbound = (tx: Transaction, projectId: string, repo: string) =>
  notExists(
    tx
      .select({ id: bindings.id })
      .from(bindings)
      .innerJoin(releases, eq(releases.id, bindings.releaseId))
      .where(and(eq(bindings.taskId, tasks.id), shipped(projectId, repo))),
  );

/** What the plan of bindings is made from. */
function readMerged({ projectId }: Connection, repo: string) {
  return db.transaction(async (tx) => ({
    releases: (
      await tx
        .select({ id: releases.id, tagName: releases.tagName, publishedAt: releases.publishedAt })
        .from(releases)
        // A release recorded by hand has the tasks a member chose for it.
        .where(and(shipped(projectId, repo), inArray(releases.source, ['release', 'tag'])))
        .orderBy(asc(releases.publishedAt), asc(releases.id))
    ).flatMap(({ publishedAt, ...release }) => (publishedAt ? [{ ...release, publishedAt }] : [])),
    pulls: (
      await tx
        .select({
          taskId: tasks.id,
          number: tasks.number,
          sha: links.mergeCommitSha,
          mergedAt: links.mergedAt,
        })
        .from(links)
        .innerJoin(tasks, eq(tasks.id, links.taskId))
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(
          and(
            eq(tasks.projectId, projectId),
            eq(links.repo, repo),
            eq(links.kind, 'pr'),
            eq(links.state, 'merged'),
            activeTask(tx),
            unbound(tx, projectId, repo),
          ),
        )
    ).flatMap(({ mergedAt, ...pull }) => (mergedAt ? [{ ...pull, mergedAt }] : [])),
  }));
}

async function writeBindings(
  tx: Transaction,
  connection: Connection,
  repo: string,
  plan: PlannedBinding[],
) {
  if (!plan.length) return 0;
  const { projectId, workspaceId } = connection;
  // GitHub was read since the plan's rows were, so both ends are checked again.
  const free = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(tasks.projectId, projectId),
        inArray(
          tasks.id,
          plan.map(({ taskId }) => taskId),
        ),
        activeTask(tx),
        unbound(tx, projectId, repo),
      ),
    )
    .orderBy(tasks.id)
    .for('share', { of: tasks });
  const published = await tx
    .select({ id: releases.id })
    .from(releases)
    .where(
      and(
        shipped(projectId, repo),
        inArray(
          releases.id,
          plan.map(({ releaseId }) => releaseId),
        ),
      ),
    )
    .for('share');
  const taskIds = new Set(free.map(({ id }) => id));
  const releaseIds = new Set(published.map(({ id }) => id));
  const values = plan
    .filter(({ taskId, releaseId }) => taskIds.has(taskId) && releaseIds.has(releaseId))
    .map((binding) => ({ ...binding, id: uuidv7(), workspaceId, projectId }));
  if (!values.length) return 0;
  const inserted = await tx
    .insert(bindings)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: bindings.id });
  return inserted.length;
}

const parsed = <T>(schema: z.ZodType<T>, items: unknown[]) =>
  items.flatMap((item) => {
    const result = schema.safeParse(item);
    return result.success ? [result.data] : [];
  });

async function run(connection: Connection, token: string): Promise<GithubBackfillResult> {
  const repo = connection.repository.toLowerCase();
  const github = new GithubApi(repo, token, AbortSignal.timeout(DEADLINE_MS));
  const readAt = new Date();
  // Both lists are read before anything is written, so a refusal leaves the project as it was.
  const pullList = await github.list('pulls?state=all&sort=updated&direction=desc', PULL_PAGES);
  const releaseList = await github.list('releases', RELEASE_PAGES);
  // A pull request updated while pages are read pushes others onto the next page again.
  const pulls = [
    ...new Map(
      parsed(pullRequestSchema, pullList.items).map((pull) => [pull.number, pull]),
    ).values(),
  ];
  // Several drafts can name one tag. The published release is the tag's.
  const found = [
    ...new Map(
      parsed(releaseSchema, releaseList.items)
        .sort((a, b) => Number(b.draft) - Number(a.draft))
        .map((release) => [release.tag_name, release]),
    ).values(),
  ];

  let linksAdded = 0;
  let linksUpdated = 0;
  for (let start = 0; start < pulls.length; start += BATCH) {
    const { added, updated } = await whileConnected(connection, (tx) =>
      writePulls(tx, connection, repo, pulls.slice(start, start + BATCH)),
    );
    linksAdded += added;
    linksUpdated += updated;
  }
  const releasesSynced = await whileConnected(connection, (tx) =>
    writeReleases(tx, connection, repo, found, readAt),
  );
  // Nothing is known of the time before the oldest release that was read.
  const oldest = found
    .flatMap(({ draft, published_at: at }) => (draft || !at ? [] : [+new Date(at)]))
    .reduce((a, b) => Math.min(a, b), Number.POSITIVE_INFINITY);
  const { plan, limited } = await planBindings({
    ...(await readMerged(connection, repo)),
    projectKey: connection.projectKey,
    after: releaseList.truncated && Number.isFinite(oldest) ? new Date(oldest) : null,
    github,
  });
  const bindingsAdded = await whileConnected(connection, (tx) =>
    writeBindings(tx, connection, repo, plan),
  );
  // Everything up to the limit is kept, and the next run goes on from it.
  if (limited) throw limited;
  return {
    prsScanned: pulls.length,
    linksAdded,
    linksUpdated,
    releasesSynced,
    bindingsAdded,
    truncated: pullList.truncated || releaseList.truncated,
  };
}

/**
 * Imports one repository's GitHub history into a project that follows it (ADR 0017): past pull
 * requests as links, past releases, and which release first shipped each task. Without a
 * connection named, the repository the project followed first. It only adds and refreshes;
 * status rules, task history and outbound webhooks are left out, as nothing just happened on
 * GitHub. One import runs at a time per project and repository.
 */
export async function backfillGithub(userId: string, projectId: string, connectionId?: string) {
  const { connection, token } = await readyConnection(userId, projectId, connectionId);
  const key = `${projectId}:${connection.id}`;
  if (running.has(key))
    throw new BackfillError('An import is already running for this project.', 409);
  running.add(key);
  try {
    return await run(connection, token);
  } finally {
    running.delete(key);
  }
}

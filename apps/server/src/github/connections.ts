import type {
  createGithubConnectionSchema,
  createGithubRepositoryConnectionSchema,
  GithubConnection,
  GithubRepositoryConnection,
  GithubStatusRules,
  updateGithubRepositoryConnectionSchema,
} from '@throw/shared';
import { and, asc, count, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { uuidv7 } from 'uuidv7';
import type { z } from 'zod';
import { db, type Transaction } from '../db/client';
import {
  githubConnections,
  projectGithubConnections,
  projectGithubSettings,
  projects,
  statuses,
} from '../db/schema';
import { memberWorkspaces } from '../lib/workspaces';
import { encryptSecret } from '../webhooks/signing';
import { githubSecretKey, githubWebhookUrl } from './config';
import { newGithubWebhookSecret, newWebhookToken } from './secrets';
import { statusRuleSet, statusRulesOf } from './statusRules';

/**
 * A workspace's connections to GitHub repositories and the projects that follow them (ADR
 * 0017). Every function here checks membership itself; the routes only map errors.
 */

export type ConnectionRow = typeof githubConnections.$inferSelect;
type Queryable = typeof db | Transaction;

export class GithubConnectionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
  ) {
    super(message);
  }
}

export const NOT_FOUND = {
  project: 'Project not found',
  workspace: 'Workspace not found',
  connection: 'Connection not found',
  notConnected: 'The project has no GitHub connection',
} as const;
const repositoryTaken = (repository: string) =>
  `This workspace already connects ${repository}. Bind its connection to the project instead.`;

const encrypt = (value: string) => encryptSecret(value, githubSecretKey);

function lastDeliveryOf(row: ConnectionRow) {
  return row.lastDeliveryAt
    ? {
        at: row.lastDeliveryAt.toISOString(),
        id: row.lastDeliveryId,
        event: row.lastDeliveryEvent,
        status: row.lastDeliveryStatus ?? ('error' as const),
        detail: row.lastDeliveryDetail,
      }
    : null;
}

/** A workspace connection's metadata: the webhook secret is shown when made, the token never. */
export function repositoryConnectionMetadata(
  row: ConnectionRow,
  projectIds: readonly string[],
  url = githubWebhookUrl,
): GithubRepositoryConnection {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    repository: row.repository,
    authMode: row.authMode,
    enabled: row.enabled,
    hasToken: row.encryptedToken !== null,
    webhookUrl: url(row.webhookToken),
    createdAt: row.createdAt.toISOString(),
    lastDelivery: lastDeliveryOf(row),
    projectIds: [...projectIds],
  };
}

/** A connection as one project follows it, with the project's shared status rules. */
export function connectionMetadata(
  row: ConnectionRow,
  projectId: string,
  statusRules: GithubStatusRules,
  url = githubWebhookUrl,
): GithubConnection & { id: string } {
  return {
    id: row.id,
    projectId,
    workspaceId: row.workspaceId,
    repository: row.repository,
    authMode: row.authMode,
    enabled: row.enabled,
    hasToken: row.encryptedToken !== null,
    webhookUrl: url(row.webhookToken),
    createdAt: row.createdAt.toISOString(),
    statusRules,
    canBackfill: row.enabled && row.encryptedToken !== null,
    lastDelivery: lastDeliveryOf(row),
  };
}

/** The projects that follow each connection, in id order. */
async function followersOf(tx: Queryable, connectionIds: string[]) {
  const rows = connectionIds.length
    ? await tx
        .select({
          connectionId: projectGithubConnections.connectionId,
          projectId: projectGithubConnections.projectId,
        })
        .from(projectGithubConnections)
        .where(inArray(projectGithubConnections.connectionId, connectionIds))
        .orderBy(asc(projectGithubConnections.projectId))
    : [];
  const map = new Map<string, string[]>(connectionIds.map((id) => [id, []]));
  for (const row of rows) map.get(row.connectionId)?.push(row.projectId);
  return map;
}

async function withFollowers(tx: Queryable, rows: ConnectionRow[]) {
  const followers = await followersOf(
    tx,
    rows.map((row) => row.id),
  );
  return rows.map((row) => repositoryConnectionMetadata(row, followers.get(row.id) ?? []));
}

/** The project, when it is in one of the user's workspaces, locked as asked. */
async function memberProject(
  tx: Queryable,
  userId: string,
  projectId: string,
  { active = false, lock }: { active?: boolean; lock?: 'share' | 'key share' } = {},
) {
  const query = tx
    .select({ id: projects.id, workspaceId: projects.workspaceId, deletedAt: projects.deletedAt })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        active ? isNull(projects.deletedAt) : undefined,
        inArray(projects.workspaceId, memberWorkspaces(tx, userId)),
      ),
    );
  const [row] = await (lock ? query.for(lock) : query);
  if (!row) throw new GithubConnectionError(NOT_FOUND.project, 404);
  return row;
}

async function requireWorkspace(tx: Queryable, userId: string, workspaceId: string) {
  const [member] = await memberWorkspaces(tx, userId, workspaceId);
  if (!member) throw new GithubConnectionError(NOT_FOUND.workspace, 404);
}

/** The connections a project follows, the first it followed first. */
export function boundConnections(tx: Queryable, projectId: string) {
  return tx
    .select({ connection: githubConnections })
    .from(projectGithubConnections)
    .innerJoin(githubConnections, eq(githubConnections.id, projectGithubConnections.connectionId))
    .where(eq(projectGithubConnections.projectId, projectId))
    .orderBy(asc(projectGithubConnections.createdAt), asc(projectGithubConnections.connectionId))
    .then((rows) => rows.map((row) => row.connection));
}

async function projectRules(tx: Queryable, projectId: string) {
  const [row] = await tx
    .select()
    .from(projectGithubSettings)
    .where(eq(projectGithubSettings.projectId, projectId));
  return statusRulesOf(row);
}

/**
 * What a project's GitHub page reads: every repository it follows, the first of them as
 * `connection` for clients that know only one, and its status rules.
 */
export async function projectView(tx: Queryable, projectId: string) {
  const statusRules = await projectRules(tx, projectId);
  const connections = (await boundConnections(tx, projectId)).map((row) =>
    connectionMetadata(row, projectId, statusRules),
  );
  return { connection: connections[0] ?? null, connections, statusRules };
}

export async function readProjectGithub(userId: string, projectId: string) {
  await memberProject(db, userId, projectId);
  return projectView(db, projectId);
}

/** The project's first connection, held for update, or a 404 for a project without one. */
async function primaryConnection(tx: Transaction, userId: string, projectId: string) {
  await memberProject(tx, userId, projectId, { lock: 'share' });
  const [first] = await boundConnections(tx, projectId);
  if (!first) throw new GithubConnectionError(NOT_FOUND.notConnected, 404);
  const [row] = await tx
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.id, first.id))
    .for('update');
  if (!row) throw new GithubConnectionError(NOT_FOUND.notConnected, 404);
  return row;
}

/** A workspace connection the user reaches, held for update. */
async function memberConnection(
  tx: Transaction,
  userId: string,
  workspaceId: string,
  connectionId: string,
) {
  const [row] = await tx
    .select()
    .from(githubConnections)
    .where(
      and(
        eq(githubConnections.id, connectionId),
        eq(githubConnections.workspaceId, workspaceId),
        inArray(githubConnections.workspaceId, memberWorkspaces(tx, userId)),
      ),
    )
    .for('update');
  if (!row) throw new GithubConnectionError(NOT_FOUND.connection, 404);
  return row;
}

const sameRepository = (workspaceId: string, repository: string) =>
  and(
    eq(githubConnections.workspaceId, workspaceId),
    sql`lower(${githubConnections.repository}) = lower(${repository})`,
  );

function insertConnection(
  tx: Transaction,
  workspaceId: string,
  userId: string,
  body: { repository: string; authMode: 'webhook' | 'token'; token?: string },
  secret: string,
) {
  return (
    tx
      .insert(githubConnections)
      .values({
        id: uuidv7(),
        workspaceId,
        repository: body.repository,
        authMode: body.authMode,
        webhookToken: newWebhookToken(),
        encryptedWebhookSecret: encrypt(secret),
        encryptedToken: body.token === undefined ? null : encrypt(body.token),
        createdBy: userId,
      })
      // The repository's index: a connection made meanwhile wins, and this one is refused.
      .onConflictDoNothing()
      .returning()
      .then(([row]) => row)
  );
}

async function bind(tx: Transaction, projectId: string, connection: ConnectionRow, userId: string) {
  const inserted = await tx
    .insert(projectGithubConnections)
    .values({
      projectId,
      connectionId: connection.id,
      workspaceId: connection.workspaceId,
      createdBy: userId,
    })
    .onConflictDoNothing()
    .returning({ projectId: projectGithubConnections.projectId });
  return inserted.length > 0;
}

/** The fields a connection update writes, or a refusal. */
function connectionChanges(
  current: ConnectionRow,
  body: z.infer<typeof updateGithubRepositoryConnectionSchema>,
) {
  // A new token implies token mode; leaving token mode forgets the stored one.
  const authMode = body.authMode ?? (body.token === undefined ? current.authMode : 'token');
  const encryptedToken =
    authMode === 'webhook'
      ? null
      : body.token === undefined
        ? current.encryptedToken
        : encrypt(body.token);
  if (authMode === 'token' && encryptedToken === null)
    throw new GithubConnectionError('Paste a token to use token mode', 400);
  return {
    ...(body.repository === undefined ? {} : { repository: body.repository }),
    ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
    authMode,
    encryptedToken,
  };
}

async function updateConnectionRow(
  tx: Transaction,
  current: ConnectionRow,
  body: z.infer<typeof updateGithubRepositoryConnectionSchema>,
) {
  if (body.repository !== undefined) {
    const [taken] = await tx
      .select({ id: githubConnections.id })
      .from(githubConnections)
      .where(
        and(
          sameRepository(current.workspaceId, body.repository),
          ne(githubConnections.id, current.id),
        ),
      );
    if (taken) throw new GithubConnectionError(repositoryTaken(body.repository), 409);
  }
  const [updated] = await tx
    .update(githubConnections)
    .set(connectionChanges(current, body))
    .where(eq(githubConnections.id, current.id))
    .returning();
  return updated!;
}

/**
 * Saves a project's status rules (ADR 0017). Every target must be a status of the project,
 * which must not be in the trash; turning a rule off always works. The statuses are held until
 * commit, so one cannot be deleted between this check and the write. The caller holds the
 * project `SHARE`, as a delivery does, so deleting a status (which locks the project first)
 * and a rules change take turns.
 */
async function saveRules(
  tx: Transaction,
  project: { id: string; deletedAt: Date | null },
  rules: Partial<GithubStatusRules>,
) {
  const targets = [
    ...new Set(Object.values(rules).filter((id): id is string => typeof id === 'string')),
  ];
  if (targets.length) {
    const found =
      project.deletedAt === null
        ? await tx
            .select({ id: statuses.id })
            .from(statuses)
            .where(and(inArray(statuses.id, targets), eq(statuses.projectId, project.id)))
            .for('key share')
        : [];
    if (found.length !== targets.length)
      throw new GithubConnectionError('Status rules must use statuses of this project', 400);
  }
  const set = statusRuleSet(rules);
  if (!Object.keys(set).length) return;
  await tx
    .insert(projectGithubSettings)
    .values({ projectId: project.id, ...set })
    .onConflictDoUpdate({ target: projectGithubSettings.projectId, set });
}

// Project routes (`…/projects/:projectId`), as clients that know one repository use them.

/**
 * Connects a project to a repository. The workspace's connection to it is made, and its secret
 * returned once, or the project is bound to the one the workspace already has, with `secret`
 * null; a token given replaces that connection's. Refused when the project follows one already.
 */
export function connectProject(
  userId: string,
  projectId: string,
  body: z.infer<typeof createGithubConnectionSchema>,
) {
  return db.transaction(async (tx) => {
    // The lock keeps the project from being purged before it is bound.
    const project = await memberProject(tx, userId, projectId, { active: true, lock: 'key share' });
    if ((await boundConnections(tx, projectId)).length)
      throw new GithubConnectionError('The project is already connected to GitHub', 409);
    let secret: string | null = null;
    let [connection] = await tx
      .select()
      .from(githubConnections)
      .where(sameRepository(project.workspaceId, body.repository))
      .for('update');
    if (connection) {
      if (body.token !== undefined)
        connection = await updateConnectionRow(tx, connection, { token: body.token });
    } else {
      secret = newGithubWebhookSecret();
      connection = await insertConnection(tx, project.workspaceId, userId, body, secret);
      if (!connection) throw new GithubConnectionError(repositoryTaken(body.repository), 409);
    }
    await bind(tx, projectId, connection, userId);
    return {
      secret,
      connection: connectionMetadata(connection, projectId, await projectRules(tx, projectId)),
    };
  });
}

/**
 * Changes the project's first connection, for every project that follows it, and the
 * project's own status rules.
 */
export function updateProjectGithub(
  userId: string,
  projectId: string,
  {
    statusRules,
    ...body
  }: z.infer<typeof updateGithubRepositoryConnectionSchema> & {
    statusRules?: Partial<GithubStatusRules>;
  },
) {
  return db.transaction(async (tx) => {
    // The project first, as a delivery takes it: deleting a status locks the project before
    // its rules are cleared, so the two take turns rather than deadlock.
    const current = await primaryConnection(tx, userId, projectId);
    if (Object.keys(body).length) await updateConnectionRow(tx, current, body);
    if (statusRules) {
      const [project] = await tx
        .select({ id: projects.id, deletedAt: projects.deletedAt })
        .from(projects)
        .where(eq(projects.id, projectId));
      await saveRules(tx, project!, statusRules);
    }
    return projectView(tx, projectId);
  });
}

/**
 * Disconnects the project from its first connection. A connection no project follows any
 * more is deleted, so its webhook URL stops answering, and a project left with none forgets
 * its status rules, as a project's own connection did.
 */
export function disconnectProject(userId: string, projectId: string) {
  return db.transaction(async (tx) => {
    await memberProject(tx, userId, projectId, { lock: 'share' });
    const [first] = await boundConnections(tx, projectId);
    if (!first) return;
    await tx
      .select({ id: githubConnections.id })
      .from(githubConnections)
      .where(eq(githubConnections.id, first.id))
      .for('update');
    await tx
      .delete(projectGithubConnections)
      .where(
        and(
          eq(projectGithubConnections.projectId, projectId),
          eq(projectGithubConnections.connectionId, first.id),
        ),
      );
    const [left] = await tx
      .select({ total: count() })
      .from(projectGithubConnections)
      .where(eq(projectGithubConnections.connectionId, first.id));
    if (!left?.total) await tx.delete(githubConnections).where(eq(githubConnections.id, first.id));
    if (!(await boundConnections(tx, projectId)).length)
      await tx.delete(projectGithubSettings).where(eq(projectGithubSettings.projectId, projectId));
  });
}

/** Replaces the project's first connection's webhook secret, which is shown once. */
export function rotateProjectSecret(userId: string, projectId: string) {
  return db.transaction(async (tx) => {
    const current = await primaryConnection(tx, userId, projectId);
    const { secret, row } = await rotateSecret(tx, current);
    return {
      secret,
      connection: connectionMetadata(row, projectId, await projectRules(tx, projectId)),
    };
  });
}

/** Moves the project's first connection to a new webhook URL. */
export function rotateProjectUrl(userId: string, projectId: string) {
  return db.transaction(async (tx) => {
    const current = await primaryConnection(tx, userId, projectId);
    const row = await rotateUrl(tx, current);
    return { connection: connectionMetadata(row, projectId, await projectRules(tx, projectId)) };
  });
}

async function rotateSecret(tx: Transaction, current: ConnectionRow) {
  const secret = newGithubWebhookSecret();
  const [row] = await tx
    .update(githubConnections)
    .set({ encryptedWebhookSecret: encrypt(secret) })
    .where(eq(githubConnections.id, current.id))
    .returning();
  return { secret, row: row! };
}

async function rotateUrl(tx: Transaction, current: ConnectionRow) {
  const [row] = await tx
    .update(githubConnections)
    .set({ webhookToken: newWebhookToken() })
    .where(eq(githubConnections.id, current.id))
    .returning();
  return row!;
}

// Bindings and rules (`…/projects/:projectId/connections/:connectionId`, `…/status-rules`).

/** Binds an active project to one of its workspace's connections. Binding twice changes nothing. */
export function bindProject(userId: string, projectId: string, connectionId: string) {
  return db.transaction(async (tx) => {
    const project = await memberProject(tx, userId, projectId, { active: true, lock: 'key share' });
    const [connection] = await tx
      .select()
      .from(githubConnections)
      .where(
        and(
          eq(githubConnections.id, connectionId),
          eq(githubConnections.workspaceId, project.workspaceId),
        ),
      )
      .for('key share');
    if (!connection) throw new GithubConnectionError(NOT_FOUND.connection, 404);
    const bound = await bind(tx, projectId, connection, userId);
    return { bound, view: await projectView(tx, projectId) };
  });
}

/** Unbinds a project, in the trash or not. The connection stays the workspace's. */
export function unbindProject(userId: string, projectId: string, connectionId: string) {
  return db.transaction(async (tx) => {
    await memberProject(tx, userId, projectId, { lock: 'key share' });
    const removed = await tx
      .delete(projectGithubConnections)
      .where(
        and(
          eq(projectGithubConnections.projectId, projectId),
          eq(projectGithubConnections.connectionId, connectionId),
        ),
      )
      .returning({ projectId: projectGithubConnections.projectId });
    if (!removed.length) throw new GithubConnectionError(NOT_FOUND.connection, 404);
    return projectView(tx, projectId);
  });
}

/** Changes the project's status rules, shared by every repository it follows. */
export function updateProjectRules(
  userId: string,
  projectId: string,
  rules: Partial<GithubStatusRules>,
) {
  return db.transaction(async (tx) => {
    const project = await memberProject(tx, userId, projectId, { lock: 'share' });
    await saveRules(tx, project, rules);
    return { statusRules: await projectRules(tx, projectId) };
  });
}

// Workspace routes (`…/workspaces/:workspaceId/connections`).

export async function listWorkspaceConnections(userId: string, workspaceId: string) {
  await requireWorkspace(db, userId, workspaceId);
  const rows = await db
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.workspaceId, workspaceId))
    .orderBy(sql`lower(${githubConnections.repository})`, asc(githubConnections.id));
  return { connections: await withFollowers(db, rows) };
}

export async function readWorkspaceConnection(
  userId: string,
  workspaceId: string,
  connectionId: string,
) {
  const [row] = await db
    .select()
    .from(githubConnections)
    .where(
      and(
        eq(githubConnections.id, connectionId),
        eq(githubConnections.workspaceId, workspaceId),
        inArray(githubConnections.workspaceId, memberWorkspaces(db, userId)),
      ),
    );
  if (!row) throw new GithubConnectionError(NOT_FOUND.connection, 404);
  const [connection] = await withFollowers(db, [row]);
  return { connection: connection! };
}

/**
 * Connects the workspace to a repository and binds the projects named, which must be its
 * active projects. The secret is returned once. One connection per repository: a second is 409.
 */
export function createWorkspaceConnection(
  userId: string,
  workspaceId: string,
  { projectIds = [], ...body }: z.infer<typeof createGithubRepositoryConnectionSchema>,
) {
  return db.transaction(async (tx) => {
    await requireWorkspace(tx, userId, workspaceId);
    const wanted = [...new Set(projectIds)].sort();
    // Held in id order, as a delivery takes them, until they are bound.
    const found = wanted.length
      ? await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              inArray(projects.id, wanted),
              eq(projects.workspaceId, workspaceId),
              isNull(projects.deletedAt),
            ),
          )
          .orderBy(asc(projects.id))
          .for('key share')
      : [];
    if (found.length !== wanted.length)
      throw new GithubConnectionError('Bind only this workspace’s active projects', 400);
    const secret = newGithubWebhookSecret();
    const connection = await insertConnection(tx, workspaceId, userId, body, secret);
    if (!connection) throw new GithubConnectionError(repositoryTaken(body.repository), 409);
    for (const projectId of wanted) await bind(tx, projectId, connection, userId);
    return { secret, connection: repositoryConnectionMetadata(connection, wanted) };
  });
}

/** Changes a workspace connection, for every project that follows it. */
export function updateWorkspaceConnection(
  userId: string,
  workspaceId: string,
  connectionId: string,
  body: z.infer<typeof updateGithubRepositoryConnectionSchema>,
) {
  return db.transaction(async (tx) => {
    const current = await memberConnection(tx, userId, workspaceId, connectionId);
    const [connection] = await withFollowers(tx, [await updateConnectionRow(tx, current, body)]);
    return { connection: connection! };
  });
}

/** Deletes a workspace connection; its bindings and delivery receipts go with it. */
export function deleteWorkspaceConnection(
  userId: string,
  workspaceId: string,
  connectionId: string,
) {
  return db.transaction(async (tx) => {
    await memberConnection(tx, userId, workspaceId, connectionId);
    await tx.delete(githubConnections).where(eq(githubConnections.id, connectionId));
  });
}

export function rotateWorkspaceSecret(userId: string, workspaceId: string, connectionId: string) {
  return db.transaction(async (tx) => {
    const current = await memberConnection(tx, userId, workspaceId, connectionId);
    const { secret, row } = await rotateSecret(tx, current);
    const [connection] = await withFollowers(tx, [row]);
    return { secret, connection: connection! };
  });
}

export function rotateWorkspaceUrl(userId: string, workspaceId: string, connectionId: string) {
  return db.transaction(async (tx) => {
    const current = await memberConnection(tx, userId, workspaceId, connectionId);
    const [connection] = await withFollowers(tx, [await rotateUrl(tx, current)]);
    return { connection: connection! };
  });
}

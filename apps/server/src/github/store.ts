import { and, asc, eq, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../db/client';
import {
  githubConnections,
  githubDeliveries,
  projectGithubConnections,
  projects,
} from '../db/schema';
import { type GithubReceiverStore, type LastDelivery, quietReason } from './receive';

/** GitHub redelivers on request for three days; a week of IDs covers that with room. */
const KEEP_DELIVERIES = sql`interval '7 days'`;

const lastDelivery = (delivery: LastDelivery) => ({
  lastDeliveryAt: delivery.at,
  lastDeliveryId: delivery.id,
  lastDeliveryEvent: delivery.event,
  lastDeliveryStatus: delivery.status,
  lastDeliveryDetail: delivery.detail,
});

/** The projects that follow a connection, in id order. */
const followers = (connectionId: string) =>
  db
    .select({ id: projects.id, trashed: sql<boolean>`${projects.deletedAt} IS NOT NULL` })
    .from(projectGithubConnections)
    .innerJoin(projects, eq(projects.id, projectGithubConnections.projectId))
    .where(eq(projectGithubConnections.connectionId, connectionId))
    .orderBy(asc(projects.id));

export const githubReceiverStore: GithubReceiverStore = {
  async connection(token) {
    const [row] = await db
      .select({
        id: githubConnections.id,
        workspaceId: githubConnections.workspaceId,
        repository: githubConnections.repository,
        enabled: githubConnections.enabled,
        encryptedWebhookSecret: githubConnections.encryptedWebhookSecret,
      })
      .from(githubConnections)
      .where(eq(githubConnections.webhookToken, token));
    return row && { ...row, projects: await followers(row.id) };
  },

  accept(connection, delivery, handle) {
    return db.transaction(async (tx) => {
      // The projects first, in id order, then the connection: every write that holds a project
      // and its connection takes them in that order (a manual link, an import, a rules change),
      // and purging a project or deleting a status locks the project before what follows from
      // it. Locking before claiming keeps a delivery racing a disable eligible for redelivery.
      const held = connection.projects.length
        ? await tx
            .select({ id: projects.id, deletedAt: projects.deletedAt })
            .from(projects)
            .where(
              inArray(
                projects.id,
                connection.projects.map((project) => project.id),
              ),
            )
            .orderBy(asc(projects.id))
            .for('share')
        : [];
      const [current] = await tx
        .select({
          enabled: githubConnections.enabled,
          repo: githubConnections.repository,
          secret: githubConnections.encryptedWebhookSecret,
        })
        .from(githubConnections)
        .where(eq(githubConnections.id, connection.id))
        .for('no key update');
      // A project bound since the token was looked up waits for the next delivery; one unbound
      // or purged meanwhile is left out, and an unbind from here on waits for this delivery.
      const bound = new Set(
        (
          await tx
            .select({ projectId: projectGithubConnections.projectId })
            .from(projectGithubConnections)
            .where(eq(projectGithubConnections.connectionId, connection.id))
            .for('key share')
        ).map((row) => row.projectId),
      );
      const following = held
        .filter((project) => bound.has(project.id))
        .map((project) => ({ id: project.id, trashed: project.deletedAt !== null }));
      const changed =
        !current ||
        current.repo.toLowerCase() !== connection.repository.toLowerCase() ||
        current.secret !== connection.encryptedWebhookSecret;
      const quiet = changed
        ? 'Connection changed before the delivery was claimed.'
        : quietReason({ enabled: current.enabled, projects: following });
      if (quiet) {
        await tx
          .update(githubConnections)
          .set(
            lastDelivery({
              at: new Date(),
              id: delivery.id,
              event: delivery.event,
              status: 'ignored',
              detail: quiet,
            }),
          )
          .where(eq(githubConnections.id, connection.id));
        return { status: 'ignored' as const, reason: quiet };
      }
      await tx
        .delete(githubDeliveries)
        .where(
          and(
            eq(githubDeliveries.connectionId, connection.id),
            lt(githubDeliveries.receivedAt, sql`now() - ${KEEP_DELIVERIES}`),
          ),
        );
      // A concurrent delivery of the same ID waits here for the first to commit or roll back.
      const [claimed] = await tx
        .insert(githubDeliveries)
        .values({ connectionId: connection.id, deliveryId: delivery.id, event: delivery.event })
        .onConflictDoNothing()
        .returning({ id: githubDeliveries.deliveryId });
      if (!claimed) return 'duplicate';
      const handled = await handle(
        tx,
        following.filter((project) => !project.trashed).map((project) => project.id),
      );
      await tx
        .update(githubConnections)
        .set(
          lastDelivery({
            at: new Date(),
            id: delivery.id,
            event: delivery.event,
            status: handled.status,
            detail: handled.status === 'ignored' ? handled.reason : null,
          }),
        )
        .where(eq(githubConnections.id, connection.id));
      return handled;
    });
  },

  async record(connectionId, delivery) {
    await db
      .update(githubConnections)
      .set(lastDelivery(delivery))
      .where(eq(githubConnections.id, connectionId));
  },
};

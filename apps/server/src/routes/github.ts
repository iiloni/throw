import { zValidator } from '@hono/zod-validator';
import {
  createGithubConnectionSchema,
  createGithubReleaseSchema,
  createGithubRepositoryConnectionSchema,
  githubBackfillResultSchema,
  githubConnectionResponseSchema,
  githubConnectionSecretResponseSchema,
  githubConnectResponseSchema,
  githubItemsQuerySchema,
  githubItemsResponseSchema,
  githubRepositoryConnectionResponseSchema,
  githubRepositoryConnectionSecretResponseSchema,
  githubRepositoryConnectionsResponseSchema,
  githubStatusRulesResponseSchema,
  linkGithubRequestSchema,
  updateGithubConnectionSchema,
  updateGithubRepositoryConnectionSchema,
  updateGithubStatusRulesSchema,
} from '@throw/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { GithubApiError } from '../github/api';
import { BackfillError, backfillGithub } from '../github/backfill';
import {
  bindProject,
  connectProject,
  createWorkspaceConnection,
  deleteWorkspaceConnection,
  disconnectProject,
  GithubConnectionError,
  listWorkspaceConnections,
  readProjectGithub,
  readWorkspaceConnection,
  rotateProjectSecret,
  rotateProjectUrl,
  rotateWorkspaceSecret,
  rotateWorkspaceUrl,
  unbindProject,
  updateProjectGithub,
  updateProjectRules,
  updateWorkspaceConnection,
} from '../github/connections';
import { findGithubItems, itemsQuestion } from '../github/items';
import { addGithubLink, LinkError, removeGithubLink } from '../github/manualLinks';
import { createRelease, listReleases, setReleaseBinding } from '../github/releases';
import { isPgError, PG_UNIQUE_VIOLATION } from '../lib/pgError';
import { requireUser } from '../lib/requireUser';

export { connectionMetadata, repositoryConnectionMetadata } from '../github/connections';

const projectParam = zValidator('param', z.object({ projectId: z.uuid() }));
const bindingParam = zValidator('param', z.object({ projectId: z.uuid(), connectionId: z.uuid() }));
const workspaceParam = zValidator('param', z.object({ workspaceId: z.uuid() }));
const connectionParam = zValidator(
  'param',
  z.object({ workspaceId: z.uuid(), connectionId: z.uuid() }),
);

/**
 * A workspace's GitHub connections and the projects that follow them (ADR 0017), for any member
 * of the workspace. Answers are uncached, and never hold the stored secret or token.
 */
export const githubRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .use(requireUser)
  .onError((err, c) => {
    if (err instanceof LinkError) return c.json({ error: err.message }, err.status);
    if (err instanceof GithubConnectionError) return c.json({ error: err.message }, err.status);
    // Two connections to one repository made or renamed at once: the index refuses the second.
    if (isPgError(err, PG_UNIQUE_VIOLATION, 'github_connections_repository'))
      return c.json({ error: 'This workspace already connects that repository' }, 409);
    if (err instanceof BackfillError) return c.json({ error: err.message }, err.status);
    if (err instanceof GithubApiError) {
      if (err.retryAfter !== undefined) c.header('Retry-After', String(err.retryAfter));
      return c.json({ error: err.message }, err.status);
    }
    throw err;
  })
  .post(
    '/tasks/:taskId/links',
    zValidator('param', z.object({ taskId: z.uuid() })),
    zValidator('json', linkGithubRequestSchema),
    async (c) => {
      const result = await addGithubLink(
        { userId: c.get('user')!.id },
        c.req.valid('param').taskId,
        c.req.valid('json'),
      );
      return c.json(result, result.txid === null ? 200 : 201);
    },
  )
  .delete(
    '/tasks/:taskId/links/:linkId',
    zValidator('param', z.object({ taskId: z.uuid(), linkId: z.uuid() })),
    async (c) => {
      const { taskId, linkId } = c.req.valid('param');
      return c.json(await removeGithubLink({ userId: c.get('user')!.id }, taskId, linkId));
    },
  )
  /**
   * Pull requests and issues to link (THR-175): recent ones, a search or one number, read from
   * GitHub with each followed repository's token. What GitHub cannot answer is a gap, never an
   * error, so pasting still works.
   */
  .get(
    '/projects/:projectId/items',
    projectParam,
    zValidator('query', githubItemsQuerySchema),
    async (c) => {
      const query = c.req.valid('query');
      return c.json(
        githubItemsResponseSchema.parse(
          await findGithubItems(
            c.get('user')!.id,
            c.req.valid('param').projectId,
            itemsQuestion(query),
            query.repo,
          ),
        ),
      );
    },
  )
  .get('/projects/:projectId/releases', projectParam, async (c) =>
    c.json(await listReleases({ userId: c.get('user')!.id }, c.req.valid('param').projectId)),
  )
  .post(
    '/projects/:projectId/releases',
    projectParam,
    zValidator('json', createGithubReleaseSchema),
    async (c) => {
      const result = await createRelease(
        { userId: c.get('user')!.id },
        c.req.valid('param').projectId,
        c.req.valid('json'),
      );
      return c.json(result, result.txid === null ? 200 : 201);
    },
  )
  .on(
    ['PUT', 'DELETE'],
    '/projects/:projectId/releases/:releaseId/tasks/:taskId',
    zValidator('param', z.object({ projectId: z.uuid(), releaseId: z.uuid(), taskId: z.uuid() })),
    async (c) => {
      const { projectId, releaseId, taskId } = c.req.valid('param');
      return c.json(
        await setReleaseBinding(
          { userId: c.get('user')!.id },
          projectId,
          releaseId,
          taskId,
          c.req.method === 'PUT',
        ),
      );
    },
  )
  /** Imports past pull requests and releases (ADR 0017), from the project's first repository. */
  .post('/projects/:projectId/backfill', projectParam, async (c) =>
    c.json(
      githubBackfillResultSchema.parse(
        await backfillGithub(c.get('user')!.id, c.req.valid('param').projectId),
      ),
    ),
  )
  /** Imports one repository's history into a project that follows it. */
  .post('/projects/:projectId/connections/:connectionId/backfill', bindingParam, async (c) => {
    const { projectId, connectionId } = c.req.valid('param');
    return c.json(
      githubBackfillResultSchema.parse(
        await backfillGithub(c.get('user')!.id, projectId, connectionId),
      ),
    );
  })
  .put('/projects/:projectId/connections/:connectionId', bindingParam, async (c) => {
    const { projectId, connectionId } = c.req.valid('param');
    const { bound, view } = await bindProject(c.get('user')!.id, projectId, connectionId);
    return c.json(githubConnectionResponseSchema.parse(view), bound ? 201 : 200);
  })
  .delete('/projects/:projectId/connections/:connectionId', bindingParam, async (c) => {
    const { projectId, connectionId } = c.req.valid('param');
    return c.json(
      githubConnectionResponseSchema.parse(
        await unbindProject(c.get('user')!.id, projectId, connectionId),
      ),
    );
  })
  .patch(
    '/projects/:projectId/status-rules',
    projectParam,
    zValidator('json', updateGithubStatusRulesSchema),
    async (c) =>
      c.json(
        githubStatusRulesResponseSchema.parse(
          await updateProjectRules(
            c.get('user')!.id,
            c.req.valid('param').projectId,
            c.req.valid('json'),
          ),
        ),
      ),
  )
  .get('/projects/:projectId', projectParam, async (c) =>
    c.json(
      githubConnectionResponseSchema.parse(
        await readProjectGithub(c.get('user')!.id, c.req.valid('param').projectId),
      ),
    ),
  )
  /**
   * Connects the project to a repository, through the workspace's connection to it. Its secret
   * is returned once, when the connection is made here.
   */
  .post(
    '/projects/:projectId',
    projectParam,
    zValidator('json', createGithubConnectionSchema),
    async (c) =>
      c.json(
        githubConnectResponseSchema.parse(
          await connectProject(
            c.get('user')!.id,
            c.req.valid('param').projectId,
            c.req.valid('json'),
          ),
        ),
        201,
      ),
  )
  .patch(
    '/projects/:projectId',
    projectParam,
    zValidator('json', updateGithubConnectionSchema),
    async (c) =>
      c.json(
        githubConnectionResponseSchema.parse(
          await updateProjectGithub(
            c.get('user')!.id,
            c.req.valid('param').projectId,
            c.req.valid('json'),
          ),
        ),
      ),
  )
  .delete('/projects/:projectId', projectParam, async (c) => {
    await disconnectProject(c.get('user')!.id, c.req.valid('param').projectId);
    return c.body(null, 204);
  })
  /** Replaces the webhook secret, which is shown once. */
  .post('/projects/:projectId/secret', projectParam, async (c) =>
    c.json(
      githubConnectionSecretResponseSchema.parse(
        await rotateProjectSecret(c.get('user')!.id, c.req.valid('param').projectId),
      ),
    ),
  )
  /** Moves the inbound webhook to a new URL. The old one stops answering at once. */
  .post('/projects/:projectId/url', projectParam, async (c) =>
    c.json(
      githubConnectionResponseSchema.parse(
        await rotateProjectUrl(c.get('user')!.id, c.req.valid('param').projectId),
      ),
    ),
  )
  .get('/workspaces/:workspaceId/connections', workspaceParam, async (c) =>
    c.json(
      githubRepositoryConnectionsResponseSchema.parse(
        await listWorkspaceConnections(c.get('user')!.id, c.req.valid('param').workspaceId),
      ),
    ),
  )
  .post(
    '/workspaces/:workspaceId/connections',
    workspaceParam,
    zValidator('json', createGithubRepositoryConnectionSchema),
    async (c) =>
      c.json(
        githubRepositoryConnectionSecretResponseSchema.parse(
          await createWorkspaceConnection(
            c.get('user')!.id,
            c.req.valid('param').workspaceId,
            c.req.valid('json'),
          ),
        ),
        201,
      ),
  )
  .get('/workspaces/:workspaceId/connections/:connectionId', connectionParam, async (c) => {
    const { workspaceId, connectionId } = c.req.valid('param');
    return c.json(
      githubRepositoryConnectionResponseSchema.parse(
        await readWorkspaceConnection(c.get('user')!.id, workspaceId, connectionId),
      ),
    );
  })
  .patch(
    '/workspaces/:workspaceId/connections/:connectionId',
    connectionParam,
    zValidator('json', updateGithubRepositoryConnectionSchema),
    async (c) => {
      const { workspaceId, connectionId } = c.req.valid('param');
      return c.json(
        githubRepositoryConnectionResponseSchema.parse(
          await updateWorkspaceConnection(
            c.get('user')!.id,
            workspaceId,
            connectionId,
            c.req.valid('json'),
          ),
        ),
      );
    },
  )
  .delete('/workspaces/:workspaceId/connections/:connectionId', connectionParam, async (c) => {
    const { workspaceId, connectionId } = c.req.valid('param');
    await deleteWorkspaceConnection(c.get('user')!.id, workspaceId, connectionId);
    return c.body(null, 204);
  })
  /** Replaces the webhook secret, which is shown once. */
  .post('/workspaces/:workspaceId/connections/:connectionId/secret', connectionParam, async (c) => {
    const { workspaceId, connectionId } = c.req.valid('param');
    return c.json(
      githubRepositoryConnectionSecretResponseSchema.parse(
        await rotateWorkspaceSecret(c.get('user')!.id, workspaceId, connectionId),
      ),
    );
  })
  /** Moves the inbound webhook to a new URL. The old one stops answering at once. */
  .post('/workspaces/:workspaceId/connections/:connectionId/url', connectionParam, async (c) => {
    const { workspaceId, connectionId } = c.req.valid('param');
    return c.json(
      githubRepositoryConnectionResponseSchema.parse(
        await rotateWorkspaceUrl(c.get('user')!.id, workspaceId, connectionId),
      ),
    );
  });

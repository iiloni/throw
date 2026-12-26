import { zValidator } from '@hono/zod-validator';
import {
  createProjectSchema,
  type ProjectIconIssue,
  setProjectIconSchema,
  updateProjectSchema,
} from '@throw/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { setProjectIcon } from '../lib/projectIconWrites';
import {
  createProject,
  deleteProject,
  StarterStatusIdTaken,
  updateProject,
} from '../lib/projectWrites';
import { requireUser } from '../lib/requireUser';

const ICON_ISSUES: Record<ProjectIconIssue, string> = {
  'too-large': 'The image is too large',
  unsupported: 'The image must be a PNG or WebP',
  'not-square': 'The image must be square',
  size: 'The image must be 16 to 512 pixels wide',
};

const INVALID_ICON = { error: 'Only the project’s uploaded image can be named' };

const idParam = zValidator('param', z.object({ id: z.uuid() }));

export const projectRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .post('/', zValidator('json', createProjectSchema), async (c) => {
    const actor = { userId: c.get('user')!.id };
    const body = c.req.valid('json');
    try {
      const result = await db.transaction((tx) => createProject(tx, actor, body));
      if (result === 'no-workspace') return c.json({ error: 'Workspace not found' }, 404);
      if (result === 'taken') return c.json({ error: 'Project id is in use' }, 409);
      if (result === 'invalid-icon') return c.json(INVALID_ICON, 400);
      return c.json(result, result.txid === null ? 200 : 201);
    } catch (error) {
      if (error instanceof StarterStatusIdTaken)
        return c.json({ error: 'Status id is in use' }, 409);
      throw error;
    }
  })
  .patch('/:id', idParam, zValidator('json', updateProjectSchema), async (c) => {
    const actor = { userId: c.get('user')!.id };
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const txid = await db.transaction((tx) => updateProject(tx, actor, id, body));
    if (txid === 'not-found') return c.json({ error: 'Project not found' }, 404);
    if (txid === 'key-taken') return c.json({ error: 'Another project has this key' }, 409);
    if (txid === 'invalid-icon') return c.json(INVALID_ICON, 400);
    return c.json({ txid });
  })
  /**
   * Uploads an image as the project's icon (THR-189). Online only: the image is checked here
   * and synced to devices with the project. A bundled icon set through `PATCH` removes it.
   */
  .put('/:id/icon', idParam, zValidator('json', setProjectIconSchema), async (c) => {
    const actor = { userId: c.get('user')!.id };
    const { id } = c.req.valid('param');
    const { data } = c.req.valid('json');
    const result = await db.transaction((tx) => setProjectIcon(tx, actor, id, data));
    if (result === 'not-found') return c.json({ error: 'Project not found' }, 404);
    if (typeof result === 'object' && result !== null)
      return c.json({ error: ICON_ISSUES[result.issue] }, 400);
    return c.json({ txid: result });
  })
  /**
   * Purges a project from the trash, with everything in it. A project that is no longer in the
   * trash, restored on another device, is left alone.
   */
  .delete('/:id', idParam, async (c) => {
    const actor = { userId: c.get('user')!.id };
    const { id } = c.req.valid('param');
    const txid = await db.transaction((tx) => deleteProject(tx, actor, id));
    // Already gone, perhaps purged by an earlier try of this same queued write.
    return c.json({ txid });
  });

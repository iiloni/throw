import { zValidator } from '@hono/zod-validator';
import {
  createMcpTokenResponseSchema,
  createMcpTokenSchema,
  mcpTokenSchema,
  mcpTokensResponseSchema,
  updateMcpTokenSchema,
} from '@throw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { uuidv7 } from 'uuidv7';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { mcpTokens, workspaces } from '../db/schema';
import { agentGrants, agentOptions, checkGrant, writeGrant } from '../lib/agents';
import { tokenMetadata as metadata, newMcpCredential, updateToken } from '../lib/mcpTokens';
import { requireUser } from '../lib/requireUser';
import { memberWorkspaces } from '../lib/workspaces';

const noAgent = { error: 'Agent not found in that workspace' };

export const mcpTokenRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .use(requireUser)
  .get('/', async (c) => {
    const userId = c.get('user')!.id;
    const [tokens, accessibleWorkspaces, agents] = await Promise.all([
      db
        .select(metadata)
        .from(mcpTokens)
        .where(and(eq(mcpTokens.userId, userId), isNull(mcpTokens.clientId)))
        .orderBy(mcpTokens.createdAt, mcpTokens.id),
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(inArray(workspaces.id, memberWorkspaces(db, userId)))
        .orderBy(workspaces.name, workspaces.id),
      agentOptions(db, userId),
    ]);
    return c.json(
      mcpTokensResponseSchema.parse({
        tokens: tokens.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
        workspaces: accessibleWorkspaces,
        canRename: true,
        agents,
        agentGrants: await agentGrants(
          db,
          tokens.map(({ id }) => id),
        ),
      }),
    );
  })
  .post('/', zValidator('json', createMcpTokenSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { workspaceId, name, ...grant } = c.req.valid('json');
    const result = await db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(eq(workspaces.id, workspaceId), inArray(workspaces.id, memberWorkspaces(tx, userId))),
        )
        .for('key share');
      if (!workspace) return 'no-workspace' as const;
      const checked = await checkGrant(tx, { userId, workspaceId, tokenName: name }, grant);
      if (!checked) return 'no-agent' as const;
      const { token, digest } = newMcpCredential();
      const [row] = await tx
        .insert(mcpTokens)
        .values({
          id: uuidv7(),
          userId,
          workspaceId,
          name,
          digest,
          agentScope: checked.agentScope,
          agentId: checked.agentId,
        })
        .returning(metadata);
      await writeGrant(tx, row!.id, checked);
      return {
        token,
        metadata: { ...row!, createdAt: row!.createdAt.toISOString() },
        agents: await agentOptions(tx, userId),
        agentGrant: (await agentGrants(tx, [row!.id]))[0],
      };
    });
    if (result === 'no-workspace') return c.json({ error: 'Workspace not found' }, 404);
    if (result === 'no-agent') return c.json(noAgent, 422);
    return c.json(createMcpTokenResponseSchema.parse(result), 201);
  })
  // A client reads the token's name on each request (`verifyMcpToken`), so its next write is
  // attributed to the new name; history already written keeps the name it was made under.
  // A rename leaves its agents as they are (THR-201). A change of agents (THR-237) applies from
  // the token's next call, for a static token or an app.
  .patch(
    '/:id',
    zValidator('param', z.object({ id: z.uuid() })),
    zValidator('json', updateMcpTokenSchema),
    async (c) => {
      const { id } = c.req.valid('param');
      const { name, ...grant } = c.req.valid('json');
      const result = await updateToken(c.get('user')!.id, id, { kind: 'token', name, grant });
      if (result === 'no-agent') return c.json(noAgent, 422);
      return result
        ? c.json(mcpTokenSchema.parse({ ...result, createdAt: result.createdAt.toISOString() }))
        : c.json({ error: 'Token not found' }, 404);
    },
  )
  .delete('/:id', zValidator('param', z.object({ id: z.uuid() })), async (c) => {
    const { id } = c.req.valid('param');
    await db
      .delete(mcpTokens)
      .where(
        and(
          isNull(mcpTokens.clientId),
          eq(mcpTokens.id, id),
          eq(mcpTokens.userId, c.get('user')!.id),
        ),
      );
    return c.body(null, 204);
  });

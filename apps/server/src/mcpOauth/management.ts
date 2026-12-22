import { randomUUID } from 'node:crypto';
import { zValidator } from '@hono/zod-validator';
import {
  oauthApprovalSchema,
  oauthCallbackSchema,
  oauthClientDomain,
  oauthConsentSchema,
  oauthGrantsSchema,
  updateOauthGrantSchema,
} from '@throw/shared';
import { and, eq, gt, inArray, isNotNull, max } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import {
  commentActivity,
  mcpTokens,
  oauthRequests,
  oauthTickets,
  structureActivity,
  taskActivity,
  workspaces,
} from '../db/schema';
import { agentGrants, agentOptions, checkGrant, writeGrant } from '../lib/agents';
import { updateToken } from '../lib/mcpTokens';
import { requireUser } from '../lib/requireUser';
import { memberWorkspaces } from '../lib/workspaces';
import { digest, fresh, future, resource } from './tokens';

const idParam = zValidator('param', z.object({ id: z.uuid() }));
const noAgent = { error: 'Agent not found in that workspace' };
/** Thrown to roll an approval back when its grant names an agent the person cannot give. */
class AgentRefused extends Error {}
function pending(c: Context, id: string) {
  return and(
    eq(oauthRequests.id, id),
    eq(oauthRequests.resource, resource),
    gt(oauthRequests.expiresAt, new Date()),
    eq(oauthRequests.browserDigest, digest(getCookie(c, 'throw_consent') ?? '')),
  );
}
function callback(request: typeof oauthRequests.$inferSelect, code?: string) {
  const url = new URL(request.redirect);
  url.searchParams.delete('code');
  url.searchParams.delete('error');
  url.searchParams.delete('state');
  if (code) url.searchParams.set('code', code);
  else url.searchParams.set('error', 'access_denied');
  if (request.state !== null) url.searchParams.set('state', request.state);
  return oauthCallbackSchema.parse({ callbackUrl: url.href });
}
/** Each grant's newest write, from the logs that attribute one to the credential. */
async function lastChanges(grants: { id: string; workspaceId: string }[]) {
  const ids = grants.map(({ id }) => id);
  const scopes = [...new Set(grants.map(({ workspaceId }) => workspaceId))];
  const logs = await Promise.all(
    [taskActivity, commentActivity, structureActivity].map((log) =>
      db
        .select({ id: log.viaTokenId, at: max(log.createdAt) })
        .from(log)
        // A grant only writes in its own workspace, which is what the logs are indexed by.
        .where(and(inArray(log.workspaceId, scopes), inArray(log.viaTokenId, ids)))
        .groupBy(log.viaTokenId),
    ),
  );
  const newest = new Map<string, Date>();
  for (const { id, at } of logs.flat()) {
    if (id && at && at > (newest.get(id) ?? new Date(0))) newest.set(id, at);
  }
  return newest;
}

/** When each grant's newest live ticket ends: its refresh token's expiry once it is in use. */
async function expiries(ids: string[]) {
  const rows = await db
    .select({ id: oauthTickets.grantId, at: max(oauthTickets.expiresAt) })
    .from(oauthTickets)
    .where(and(inArray(oauthTickets.grantId, ids), gt(oauthTickets.expiresAt, new Date())))
    .groupBy(oauthTickets.grantId);
  return new Map(rows.map(({ id, at }) => [id, at]));
}

export const oauthManagement = new Hono<AppEnv>()
  .use(async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  })
  .use(requireUser)
  .get('/requests/:id', idParam, async (c) => {
    const [row] = await db
      .select()
      .from(oauthRequests)
      .where(pending(c, c.req.valid('param').id));
    if (!row) return c.json({ error: 'Request expired or unavailable' }, 404);
    const userId = c.get('user')!.id;
    const [available, agents] = await Promise.all([
      db
        .select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces)
        .where(inArray(workspaces.id, memberWorkspaces(db, userId)))
        .orderBy(workspaces.name, workspaces.id),
      agentOptions(db, userId),
    ]);
    return c.json(
      oauthConsentSchema.parse({
        clientId: row.clientId,
        clientName: row.clientName,
        clientDomain: oauthClientDomain(row.clientId),
        redirectHost: new URL(row.redirect).host,
        scope: 'mcp',
        workspaces: available,
        agents,
      }),
    );
  })
  .post('/requests/:id/deny', idParam, async (c) => {
    const [row] = await db
      .delete(oauthRequests)
      .where(pending(c, c.req.valid('param').id))
      .returning();
    return row ? c.json(callback(row)) : c.json({ error: 'Request expired or unavailable' }, 404);
  })
  .post('/requests/:id/approve', idParam, zValidator('json', oauthApprovalSchema), async (c) => {
    const userId = c.get('user')!.id;
    const { name, workspaceId, ...grant } = c.req.valid('json');
    const approve = db.transaction(async (tx) => {
      const [workspace] = await tx
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(eq(workspaces.id, workspaceId), inArray(workspaces.id, memberWorkspaces(tx, userId))),
        )
        .for('key share');
      if (!workspace) return null;
      // The request is spent first, so a named agent is made only for an approval that lands.
      // A refused grant rolls the request back with it, for the person to choose again.
      const [row] = await tx
        .delete(oauthRequests)
        .where(pending(c, c.req.valid('param').id))
        .returning();
      if (!row) return null;
      const checked = await checkGrant(tx, { userId, workspaceId, tokenName: name }, grant);
      if (!checked) throw new AgentRefused();
      const grantId = randomUUID();
      await tx.insert(mcpTokens).values({
        id: grantId,
        userId,
        workspaceId,
        agentScope: checked.agentScope,
        agentId: checked.agentId,
        name,
        clientId: row.clientId,
        clientName: row.clientName,
        resource,
      });
      await writeGrant(tx, grantId, checked);
      const code = fresh('code');
      await tx.insert(oauthTickets).values({
        grantId,
        kind: 'code',
        digest: digest(code),
        redirect: row.redirect,
        challenge: row.challenge,
        expiresAt: future(120),
      });
      return callback(row, code);
    });
    let result: Awaited<typeof approve>;
    try {
      result = await approve;
    } catch (error) {
      if (error instanceof AgentRefused) return c.json(noAgent, 422);
      throw error;
    }
    return result ? c.json(result) : c.json({ error: 'Request or workspace unavailable' }, 404);
  })
  .get('/grants', async (c) => {
    const rows = await db
      .select({
        id: mcpTokens.id,
        name: mcpTokens.name,
        workspaceId: mcpTokens.workspaceId,
        clientId: mcpTokens.clientId,
        clientName: mcpTokens.clientName,
        createdAt: mcpTokens.createdAt,
      })
      .from(mcpTokens)
      .where(and(eq(mcpTokens.userId, c.get('user')!.id), isNotNull(mcpTokens.clientId)))
      .orderBy(mcpTokens.createdAt);
    const [changed, ends] = await Promise.all([
      lastChanges(rows),
      expiries(rows.map(({ id }) => id)),
    ]);
    return c.json(
      oauthGrantsSchema.parse({
        agentGrants: await agentGrants(
          db,
          rows.map(({ id }) => id),
        ),
        grants: rows.map((row) => ({
          ...row,
          createdAt: row.createdAt.toISOString(),
          lastChangeAt: changed.get(row.id)?.toISOString() ?? null,
          expiresAt: ends.get(row.id)?.toISOString() ?? null,
        })),
      }),
    );
  })
  // Changes the agents an app acts as (THR-237), from its next call. It keeps its name.
  .patch('/grants/:id', idParam, zValidator('json', updateOauthGrantSchema), async (c) => {
    const { name: _name, ...grant } = c.req.valid('json');
    const result = await updateToken(c.get('user')!.id, c.req.valid('param').id, {
      kind: 'app',
      grant,
    });
    if (result === 'no-agent') return c.json(noAgent, 422);
    return result ? c.body(null, 204) : c.json({ error: 'App not found' }, 404);
  })
  .delete('/grants/:id', idParam, async (c) => {
    await db
      .delete(mcpTokens)
      .where(
        and(
          eq(mcpTokens.userId, c.get('user')!.id),
          isNotNull(mcpTokens.clientId),
          eq(mcpTokens.id, c.req.valid('param').id),
        ),
      );
    return c.body(null, 204);
  });

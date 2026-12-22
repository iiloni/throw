import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_PROTOCOL_HEADER,
  agentSchema,
  createMcpTokenResponseSchema,
  mcpTokenSchema,
  mcpTokensResponseSchema,
  mcpTools,
  oauthCallbackSchema,
  oauthGrantsSchema,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { dumpDatabase, restoreDatabase } from '../backups/postgres';
import { migrationsFolder } from '../db/migrations';

const tokenPair = z.object({ access_token: z.string(), refresh_token: z.string() });
const origin = 'http://localhost:3000';
const resource = `${origin}/api/mcp`;
const redirect = 'https://connector.example/callback';
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');
const base = process.env.THROW_TEST_POSTGRES;
describe.skipIf(!base)('MCP OAuth against Postgres', () => {
  const database = `throw_oauth_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let session: string;
  let client: string;
  let workspace: string;
  function request(path: string, init: RequestInit = {}) {
    return app.request(origin + path, {
      ...init,
      headers: { Host: 'localhost:3000', [API_PROTOCOL_HEADER]: '1', ...init.headers },
    });
  }
  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return request(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...headers },
    });
  }
  const owner = () => ({ Authorization: `Bearer ${session}` });
  function authorize(overrides: Record<string, string> = {}) {
    return request(
      `/api/oauth/authorize?${new URLSearchParams({ client_id: client, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', resource, response_type: 'code', state: 'opaque state', ...overrides })}`,
    );
  }
  async function pending() {
    const response = await authorize();
    expect(response.status).toBe(302);
    const id = new URL(response.headers.get('Location')!).searchParams.get('requestId');
    return {
      path: `/api/mcp-oauth/requests/${id}`,
      headers: { ...owner(), Cookie: response.headers.get('Set-Cookie')!.split(';')[0]! },
    };
  }
  function token(
    values: Record<string, string>,
    contentType = 'application/x-www-form-urlencoded',
  ) {
    return request('/api/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': contentType },
      body: new URLSearchParams({ resource, client_id: client, ...values }),
    });
  }
  async function approved(grant: Record<string, unknown> = {}) {
    const { path, headers } = await pending();
    const approved = await post(
      `${path}/approve`,
      { workspaceId: workspace, name: 'Agent', ...grant },
      headers,
    );
    expect(approved.status).toBe(200);
    const callback = new URL(oauthCallbackSchema.parse(await approved.json()).callbackUrl);
    expect(callback.searchParams.get('state')).toBe('opaque state');
    return {
      grant_type: 'authorization_code',
      code: callback.searchParams.get('code')!,
      redirect_uri: redirect,
      code_verifier: verifier,
    };
  }
  async function call(access: string, name: string, args: Record<string, unknown>) {
    const r = await post(
      '/api/mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { Authorization: `Bearer ${access}`, Accept: 'application/json, text/event-stream' },
    );
    expect(r.status).toBe(200);
    const body = z
      .object({
        result: z.object({ isError: z.boolean().optional(), structuredContent: z.unknown() }),
      })
      .parse(await r.json());
    expect(body.result?.isError, JSON.stringify(body)).not.toBe(true);
    return body.result.structuredContent;
  }
  beforeAll(async () => {
    control = postgres(base!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(base!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    const clientDb = await import('../db/client');
    sql = clientDb.sql;
    await migrate(clientDb.db, { migrationsFolder });
    app = (await import('../app')).createApp();
    const signup = await post(
      '/api/auth/sign-up/email',
      { name: 'Owner', email: 'owner@example.com', password: 'password123' },
      { Origin: origin },
    );
    session = signup.headers.get('set-auth-token')!;
    const [row] = await sql`select id from workspaces`;
    workspace = row!.id;
    const r = await post('/api/oauth/register', {
      client_name: 'Example connector',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'urn:ietf:params:oauth:grant-type:jwt-bearer'],
    });
    expect(r.status).toBe(201);
    const metadata = z
      .object({ grant_types: z.array(z.string()), client_id: z.string() })
      .parse(await r.json());
    expect(metadata.grant_types).toEqual(['authorization_code', 'refresh_token']);
    client = metadata.client_id;
  }, 60000);
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });
  it('discovers both metadata documents from the canonical challenge and guards preflight', async () => {
    const response = await request('/api/mcp');
    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`,
    );
    for (const path of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
    ]) {
      const r = await request(path);
      expect(await r.json()).toMatchObject({ resource, authorization_servers: [origin] });
      expect(r.headers.get('Access-Control-Allow-Origin')).toBe('*');
    }
    expect(await (await request('/.well-known/oauth-authorization-server')).json()).toMatchObject({
      issuer: origin,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ['S256'],
    });
    for (const path of [
      '/api/oauth/register',
      '/api/oauth/token',
      '/.well-known/oauth-authorization-server',
    ]) {
      expect((await request(path, { method: 'OPTIONS' })).status).toBe(204);
      expect(
        (await request(path, { method: 'OPTIONS', headers: { Host: 'elsewhere.example' } })).status,
      ).toBe(403);
    }
  });
  it('inspects browser-bound consent, refuses invalid requests and denies once', async () => {
    for (const overrides of [
      { code_challenge_method: 'plain' },
      { resource: origin },
      { redirect_uri: 'https://other.example' },
      { client_id: 'https://127.0.0.1/client.json' },
    ] as Record<string, string>[])
      expect((await authorize(overrides)).status).toBe(400);
    const { path, headers } = await pending();
    expect((await request(path, { headers: owner() })).status).toBe(404);
    expect((await request(path, { headers: { Cookie: headers.Cookie } })).status).toBe(401);
    expect(await (await request(path, { headers })).json()).toMatchObject({
      clientName: 'Example connector',
      clientDomain: null,
      redirectHost: 'connector.example',
      workspaces: [{ id: workspace }],
    });
    const denied = await post(`${path}/deny`, {}, headers);
    expect(
      new URL(oauthCallbackSchema.parse(await denied.json()).callbackUrl).searchParams.get('error'),
    ).toBe('access_denied');
    expect(
      (await post(`${path}/approve`, { name: 'Agent', workspaceId: workspace }, headers)).status,
    ).toBe(404);
  });
  it('binds exchanges, preserves replay and attribution across rotation and revokes on reuse', async () => {
    const params = await approved();
    for (const invalid of [
      { code_verifier: 'x'.repeat(43) },
      { resource: origin },
      { client_id: 'other' },
      { redirect_uri: origin },
    ] as Record<string, string>[])
      expect((await token({ ...params, ...invalid })).status).toBe(400);
    const issued = tokenPair.parse(
      await (await token(params, 'Application/X-WWW-Form-Urlencoded ; charset=UTF-8')).json(),
    );
    // An expired ticket in a different, inactive grant is collectible without touching live tokens.
    const abandoned = await approved();
    const { digest, pruneExpiredTickets } = await import('./tokens');
    const codeDigest = digest(abandoned.code);
    const [expired] =
      await sql`update oauth_tickets set expires_at=now()-interval '1 minute' where digest=${codeDigest} returning grant_id`;
    await pruneExpiredTickets();
    expect(await sql`select 1 from oauth_tickets where digest=${codeDigest}`).toHaveLength(0);
    await sql`delete from mcp_tokens where id=${expired!.grant_id}`;
    const listed = async () =>
      oauthGrantsSchema.parse(
        await (await request('/api/mcp-oauth/grants', { headers: owner() })).json(),
      ).grants[0]!;
    const unused = await listed();
    expect(unused.lastChangeAt).toBeNull();
    // The refresh token's end, not the access token's fifteen minutes.
    expect(Date.parse(unused.expiresAt!) - Date.now()).toBeGreaterThan(29 * 86_400_000);
    const operation = { name: 'Integration', operationId: uuidv7() };
    const changes = async (access: string, args: Record<string, unknown>) =>
      mcpTools.list_changes.output.parse(await call(access, 'list_changes', args));
    const { cursor } = await changes(issued.access_token, {});
    // Reading is not a change.
    expect((await listed()).lastChangeAt).toBeNull();
    const first = await call(issued.access_token, 'create_project', operation);
    expect(Date.parse((await listed()).lastChangeAt!)).toBeGreaterThanOrEqual(
      Date.parse(unused.createdAt),
    );
    const [held] = await sql`select max(expires_at) as at from oauth_tickets where used = false`;
    await sql`update oauth_tickets set expires_at=now()-interval '1 minute'`;
    expect((await listed()).expiresAt).toBeNull();
    await sql`update oauth_tickets set expires_at=${held!.at}`;
    const refresh = { grant_type: 'refresh_token', refresh_token: issued.refresh_token };
    const rotated = tokenPair.parse(await (await token(refresh)).json());
    expect(rotated.refresh_token).not.toBe(issued.refresh_token);
    expect(await call(rotated.access_token, 'create_project', operation)).toEqual(first);
    expect((await changes(rotated.access_token, { since: cursor })).changes).toEqual([]);
    expect(
      (await changes(rotated.access_token, { since: cursor, includeOwn: true })).changes,
    ).toContainEqual(
      expect.objectContaining({ actor: expect.objectContaining({ viaToken: 'Agent' }) }),
    );
    expect((await token(refresh)).status).toBe(400);
    expect(
      (await request('/api/mcp', { headers: { Authorization: `Bearer ${rotated.access_token}` } }))
        .status,
    ).toBe(401);
    expect((await token({ ...refresh, refresh_token: rotated.refresh_token })).status).toBe(400);
  });
  it('serializes concurrent code redemption and revokes the first exchange on replay', async () => {
    const params = await approved();
    const responses = await Promise.all([token(params), token(params)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
    const pair = tokenPair.parse(await responses.find((r) => r.status === 200)!.json());
    expect(
      (await request('/api/mcp', { headers: { Authorization: `Bearer ${pair.access_token}` } }))
        .status,
    ).toBe(401);
  });
  it('accepts static tokens and lists and revokes disconnected grants after membership ends', async () => {
    const staticToken = createMcpTokenResponseSchema.parse(
      await (
        await post('/api/mcp-tokens', { name: 'Static', workspaceId: workspace }, owner())
      ).json(),
    );
    expect(
      mcpTools.list_workspaces.output.parse(await call(staticToken.token, 'list_workspaces', {}))
        .items[0]!.id,
    ).toBe(workspace);
    const issued = tokenPair.parse(await (await token(await approved())).json());
    const [member] =
      await sql`DELETE FROM workspace_members WHERE workspace_id=${workspace} RETURNING user_id`;
    expect(
      (await request('/api/mcp', { headers: { Authorization: `Bearer ${issued.access_token}` } }))
        .status,
    ).toBe(401);
    const { grants } = oauthGrantsSchema.parse(
      await (await request('/api/mcp-oauth/grants', { headers: owner() })).json(),
    );
    expect(grants).toHaveLength(1);
    expect(
      (
        await request(`/api/mcp-oauth/grants/${grants[0]!.id}`, {
          method: 'DELETE',
          headers: owner(),
        })
      ).status,
    ).toBe(204);
    expect(await sql`select digest from oauth_tickets`).toHaveLength(0);
    await sql`INSERT INTO workspace_members (workspace_id,user_id,role) VALUES (${workspace},${member!.user_id},'owner')`;
  });
  it('renames only the owner’s static tokens and attributes later writes to the new name', async () => {
    const created = createMcpTokenResponseSchema.parse(
      await (
        await post('/api/mcp-tokens', { name: 'Before rename', workspaceId: workspace }, owner())
      ).json(),
    );
    const rename = (id: string, body: unknown, headers: Record<string, string> = owner()) =>
      request(`/api/mcp-tokens/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...headers },
      });
    const changes = async (args: Record<string, unknown>) =>
      mcpTools.list_changes.output.parse(await call(created.token, 'list_changes', args));
    const { cursor } = await changes({});
    await call(created.token, 'create_project', { name: 'Named before', operationId: uuidv7() });

    for (const name of ['', '   ', 'x'.repeat(81), 'Tab\tname'])
      expect((await rename(created.metadata.id, { name })).status).toBe(400);
    expect((await rename(created.metadata.id, { name: 'Ok', workspaceId: workspace })).status).toBe(
      400,
    );
    expect((await rename('not-a-uuid', { name: 'Ok' })).status).toBe(400);
    expect((await rename(uuidv7(), { name: 'Ok' })).status).toBe(404);

    const renamed = await rename(created.metadata.id, { name: '  After rename  ' });
    expect(renamed.status).toBe(200);
    expect(renamed.headers.get('Cache-Control')).toBe('no-store');
    expect(mcpTokenSchema.parse(await renamed.json())).toEqual({
      ...created.metadata,
      name: 'After rename',
    });
    const inventory = mcpTokensResponseSchema.parse(
      await (await request('/api/mcp-tokens', { headers: owner() })).json(),
    );
    expect(inventory.canRename).toBe(true);
    expect(inventory.tokens).toContainEqual({ ...created.metadata, name: 'After rename' });

    // The same credential keeps working; its next write carries the new name, and history
    // written before keeps the name it was made under.
    await call(created.token, 'create_project', { name: 'Named after', operationId: uuidv7() });
    const projects = (await changes({ since: cursor, includeOwn: true })).changes.filter(
      (change) => change.type === 'project' && change.kind === 'created',
    );
    expect(projects.map((change) => change.actor.viaToken)).toEqual([
      'Before rename',
      'After rename',
    ]);

    // An OAuth client's grant is managed under Connected apps, never renamed here.
    await token(await approved());
    const [grant] = await sql`SELECT id, name FROM mcp_tokens WHERE client_id IS NOT NULL LIMIT 1`;
    expect((await rename(grant!.id, { name: 'Hijacked' })).status).toBe(404);
    expect((await sql`SELECT name FROM mcp_tokens WHERE id=${grant!.id}`)[0]!.name).toBe(
      grant!.name,
    );

    // Another account cannot rename (or learn about) this token.
    const { env } = await import('../env');
    const registration = env.REGISTRATION;
    env.REGISTRATION = 'open';
    try {
      const stranger = await post(
        '/api/auth/sign-up/email',
        { name: 'Stranger', email: 'stranger@example.com', password: 'password123' },
        { Origin: origin },
      );
      const strangerSession = stranger.headers.get('set-auth-token')!;
      const refused = await rename(
        created.metadata.id,
        { name: 'Hijacked' },
        { Authorization: `Bearer ${strangerSession}` },
      );
      expect(refused.status).toBe(404);
    } finally {
      env.REGISTRATION = registration;
    }
    expect((await rename(created.metadata.id, { name: 'Ok' }, {})).status).toBe(401);
    expect((await sql`SELECT name FROM mcp_tokens WHERE id=${created.metadata.id}`)[0]!.name).toBe(
      'After rename',
    );
  });
  it('approves an app for several agents and changes them later (THR-237)', async () => {
    const agentId = async (name: string) =>
      agentSchema.parse(
        await (await post('/api/agents', { workspaceId: workspace, name }, owner())).json(),
      ).id;
    const lead = await agentId('Lead');
    const critic = await agentId('Critic');
    const grant = { workspaceId: workspace, name: 'Harness app', agentScope: 'selected' };
    const { path, headers } = await pending();
    // An agent that is not the person's refuses the approval and leaves the request to retry.
    const refused = await post(
      `${path}/approve`,
      { ...grant, allowedAgentIds: [lead, uuidv7()] },
      headers,
    );
    expect(refused.status).toBe(422);
    const approval = await post(
      `${path}/approve`,
      { ...grant, allowedAgentIds: [lead, critic] },
      headers,
    );
    expect(approval.status).toBe(200);
    const code = new URL(oauthCallbackSchema.parse(await approval.json()).callbackUrl).searchParams;
    const { access_token } = tokenPair.parse(
      await (
        await token({
          grant_type: 'authorization_code',
          code: code.get('code')!,
          redirect_uri: redirect,
          code_verifier: verifier,
        })
      ).json(),
    );
    expect(await call(access_token, 'list_agents', {})).toMatchObject({
      defaultAgentId: null,
      agents: [{ id: critic }, { id: lead }],
    });
    await call(access_token, 'list_projects', { asAgent: 'Critic' });

    const apps = async () =>
      oauthGrantsSchema.parse(
        await (await request('/api/mcp-oauth/grants', { headers: owner() })).json(),
      );
    const { grants, agentGrants } = await apps();
    const app = grants.find(({ name }) => name === 'Harness app')!;
    expect(agentGrants).toContainEqual({
      tokenId: app.id,
      agentScope: 'selected',
      agentId: null,
      allowedAgentIds: [critic, lead],
    });
    const change = (body: unknown) =>
      request(`/api/mcp-oauth/grants/${app.id}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', ...owner() },
      });
    expect((await change({ agentScope: 'pinned', agent: { id: lead } })).status).toBe(204);
    expect((await apps()).agentGrants).toContainEqual({
      tokenId: app.id,
      agentScope: 'pinned',
      agentId: lead,
      allowedAgentIds: [],
    });
    // An app keeps its name, and the static token route leaves apps alone.
    expect((await change({ name: 'Renamed' })).status).toBe(400);
    const asToken = await request(`/api/mcp-tokens/${app.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ agentScope: 'all' }),
      headers: { 'Content-Type': 'application/json', ...owner() },
    });
    expect(asToken.status).toBe(404);
    expect(
      (
        await change({
          agentScope: 'selected',
          allowedAgentIds: [lead, critic],
          agent: { id: lead },
        })
      ).status,
    ).toBe(204);
  });
  it('omits OAuth secrets from archives and clears live grants when restoring', async () => {
    // A grant shared by agents, so every credential table has rows of its own.
    const archivist = agentSchema.parse(
      await (
        await post('/api/agents', { workspaceId: workspace, name: 'Archivist' }, owner())
      ).json(),
    ).id;
    await token(await approved({ agentScope: 'selected', allowedAgentIds: [archivist] }));
    await pending();
    const dir = await mkdtemp(join(tmpdir(), 'throw-oauth-backup-'));
    const url = new URL(base!);
    url.pathname = database;
    const archive = join(dir, 'database.dump');
    try {
      await dumpDatabase(url.href, archive);
      const catalog = execFileSync('pg_restore', ['--list', archive], { encoding: 'utf8' });
      const tables = [
        'mcp_tokens',
        'mcp_token_agents',
        'oauth_clients',
        'oauth_requests',
        'oauth_tickets',
      ];
      for (const table of tables) {
        expect(catalog).not.toContain(`TABLE DATA public ${table} `);
        expect(await sql`SELECT 1 FROM ${sql(table)} LIMIT 1`).toHaveLength(1);
      }
      await restoreDatabase(url.href, archive, { workDir: dir, migrationsFolder });
      for (const table of tables) {
        expect(await sql`SELECT 1 FROM ${sql(table)} LIMIT 1`).toHaveLength(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});

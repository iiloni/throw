import { createHash, randomUUID } from 'node:crypto';
import {
  type Agent,
  API_PROTOCOL_HEADER,
  agentSchema,
  agentsResponseSchema,
  createMcpTokenResponseSchema,
  mcpTokensResponseSchema,
  mcpTools,
  mentionablesResponseSchema,
  mentionLink,
  oauthCallbackSchema,
  oauthConsentSchema,
  STARTER_STATUSES,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const origin = 'http://localhost:3000';
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const paragraph = (...content: object[]) => [{ type: 'paragraph', content }];
const text = (value: string) => ({ type: 'text', text: value, styles: {} });

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'agents apart from their tokens (THR-201)',
  { timeout: 30_000 },
  () => {
    const database = `throw_agents_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: { id: string; token: string };
    let stranger: { id: string; token: string };
    let workspaceId: string;
    let strangerWorkspace: string;
    let taskId: string;

    function request(path: string, method = 'GET', payload?: unknown, as = owner) {
      return app.request(`${origin}/api/${path}`, {
        method,
        headers: {
          Host: 'localhost:3000',
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
          Origin: origin,
          Authorization: `Bearer ${as.token}`,
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    }
    async function ok(response: Response, status = 200) {
      expect(response.status, await response.clone().text()).toBe(status);
      return status === 204 ? null : (response.json() as Promise<unknown>);
    }
    async function signUp(name: string) {
      const response = await app.request(`${origin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { [API_PROTOCOL_HEADER]: '1', 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({
          name,
          email: `${randomUUID()}@example.com`,
          password: 'password123',
        }),
      });
      expect(response.status).toBe(200);
      return {
        ...signupResponse.parse(await response.json()).user,
        token: response.headers.get('set-auth-token')!,
      };
    }
    const createAgent = async (fields: Record<string, unknown>, status = 201) =>
      agentSchema.parse(
        await ok(await request('agents', 'POST', { workspaceId, ...fields }), status),
      );
    const listAgents = async () =>
      agentsResponseSchema.parse(await ok(await request(`agents?workspaceId=${workspaceId}`)))
        .agents;
    const find = (agents: Agent[], id: string) => agents.find((agent) => agent.id === id);
    async function createToken(name: string, agent?: unknown) {
      const made = createMcpTokenResponseSchema.parse(
        await ok(
          await request('mcp-tokens', 'POST', {
            workspaceId,
            name,
            ...(agent === undefined ? {} : { agent }),
          }),
          201,
        ),
      );
      // Which agent a token acts as comes with the agents, not on the token, which older apps
      // read strictly (ADR 0003).
      const agentId = made.agents?.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))?.id;
      expect(made.metadata).not.toHaveProperty('agentId');
      return { secret: made.token, id: made.metadata.id, agentId: agentId! };
    }
    function mcp(secret: string, method: string, params: object = {}) {
      return app.request(`${origin}/api/mcp`, {
        method: 'POST',
        headers: {
          Host: 'localhost:3000',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
    }
    const initialize = (secret: string) =>
      mcp(secret, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'Test agent', version: '1.0.0' },
      });

    beforeAll(async () => {
      control = postgres(testPostgres!);
      await control`CREATE DATABASE ${control(database)}`;
      const url = new URL(testPostgres!);
      url.pathname = database;
      vi.stubEnv('DATABASE_URL', url.href);
      const { env } = await import('../env');
      const client = await import('../db/client');
      sql = client.sql;
      await migrate(client.db, { migrationsFolder });
      app = (await import('../app')).createApp();
      env.REGISTRATION = 'open';
      owner = await signUp('Itai');
      stranger = await signUp('Stranger');
      const memberOf = async (userId: string) =>
        (await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId}`)[0]!
          .workspace_id as string;
      workspaceId = await memberOf(owner.id);
      strangerWorkspace = await memberOf(stranger.id);
      const projectId = uuidv7();
      const ids = STARTER_STATUSES.map(() => uuidv7());
      await ok(
        await request('projects', 'POST', {
          id: projectId,
          workspaceId,
          key: 'AGT',
          name: 'Agents',
          color: 'teal',
          icon: null,
          position: 'a0',
          statuses: STARTER_STATUSES.map((starter, i) => ({
            ...starter,
            id: ids[i],
            position: 'a0',
            isDefault: true,
          })),
        }),
        201,
      );
      taskId = uuidv7();
      await ok(
        await request('tasks', 'POST', {
          id: taskId,
          projectId,
          title: 'Review the spec',
          description: null,
          descriptionVersion: null,
          position: 'a0',
          parentId: null,
        }),
        201,
      );
    }, 60_000);
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    it('creates and edits an agent apart from any token, for its owner only', async () => {
      const reviewer = await createAgent({
        name: 'Reviewer',
        subtitle: '  Reviews PRs & specs ',
        color: 'violet',
        icon: 'eye',
        instructions: '  Request changes; never merge.  ',
      });
      expect(reviewer).toMatchObject({
        name: 'Reviewer',
        subtitle: 'Reviews PRs & specs',
        color: 'violet',
        icon: 'eye',
        instructions: 'Request changes; never merge.',
        paused: false,
        connections: [],
      });
      // Names are unique per owner in a workspace, and uploaded icons are a project's alone.
      await ok(await request('agents', 'POST', { workspaceId, name: 'Reviewer' }), 409);
      await ok(
        await request('agents', 'POST', { workspaceId, name: 'X', icon: 'custom:abc' }),
        400,
      );
      // A workspace the person is not in, and an agent that is not theirs, are out of reach.
      await ok(
        await request('agents', 'POST', { workspaceId: strangerWorkspace, name: 'Spy' }),
        404,
      );
      await ok(await request(`agents/${reviewer.id}`, 'PATCH', { name: 'Mine' }, stranger), 404);
      expect(
        agentsResponseSchema.parse(
          await ok(await request(`agents?workspaceId=${workspaceId}`, 'GET', undefined, stranger)),
        ).agents,
      ).toEqual([]);

      const renamed = agentSchema.parse(
        await ok(
          await request(`agents/${reviewer.id}`, 'PATCH', {
            name: 'Spec Reviewer',
            subtitle: '',
            instructions: null,
          }),
        ),
      );
      expect(renamed).toMatchObject({ name: 'Spec Reviewer', subtitle: null, instructions: null });
      await createAgent({ name: 'Designer' });
      await ok(await request(`agents/${reviewer.id}`, 'PATCH', { name: 'Designer' }), 409);
    });

    it('places a new token on a chosen agent, a named one, or the one of its own name', async () => {
      const designer = (await listAgents()).find(({ name }) => name === 'Designer')!;
      const chosen = await createToken('T3 Code laptop', { id: designer.id });
      expect(chosen.agentId).toBe(designer.id);
      const named = await createToken('T3 Code desktop', { name: 'Designer' });
      expect(named.agentId).toBe(designer.id);
      const fresh = await createToken('Claude', { name: 'Orchestrator' });
      const defaulted = await createToken('Orchestrator');
      expect(defaulted.agentId).toBe(fresh.agentId);
      // An agent of another workspace, or someone else's, is refused.
      const theirs = agentSchema.parse(
        await ok(
          await request(
            'agents',
            'POST',
            { workspaceId: strangerWorkspace, name: 'Theirs' },
            stranger,
          ),
          201,
        ),
      );
      await ok(
        await request('mcp-tokens', 'POST', {
          workspaceId,
          name: 'Nope',
          agent: { id: theirs.id },
        }),
        422,
      );

      // The token list says which agent each token acts as, and offers the agents.
      const inventory = mcpTokensResponseSchema.parse(await ok(await request('mcp-tokens')));
      expect(inventory.tokens.find(({ id }) => id === chosen.id)).not.toHaveProperty('agentId');
      expect(inventory.agents?.find(({ id }) => id === designer.id)?.tokenIds).toContain(chosen.id);
      expect(inventory.agents?.map(({ name }) => name)).toEqual([
        'Designer',
        'Orchestrator',
        'Spec Reviewer',
      ]);
      const listed = find(await listAgents(), designer.id)!;
      expect(listed.connections.map(({ name, kind }) => [name, kind])).toEqual([
        ['T3 Code laptop', 'token'],
        ['T3 Code desktop', 'token'],
      ]);

      // Renaming a token names the machine, and leaves its agent as it was.
      await ok(await request(`mcp-tokens/${chosen.id}`, 'PATCH', { name: 'T3 Code old laptop' }));
      const after = find(await listAgents(), designer.id)!;
      expect(after.name).toBe('Designer');
      expect(after.connections.map(({ name }) => name)).toContain('T3 Code old laptop');
    });

    it('notes when a token was last used, and attributes its writes to its agent', async () => {
      const tester = await createToken('CI runner', { name: 'Tester' });
      expect(find(await listAgents(), tester.agentId)!.connections[0]!.lastUsedAt).toBeNull();
      const response = await initialize(tester.secret);
      expect(response.status).toBe(200);
      await vi.waitFor(async () =>
        expect(find(await listAgents(), tester.agentId)!.connections[0]!.lastUsedAt).not.toBeNull(),
      );

      const { addCommentTool } = await import('../mcp/write');
      const { getTask } = await import('../mcp/read');
      const actor = {
        userId: owner.id,
        workspaceId,
        viaTokenName: 'CI runner',
        tokenId: tester.id,
        viaAgentId: tester.agentId,
        agentName: 'Agent',
        access: 'full' as const,
        projectIds: null,
      };
      const { commentId } = await addCommentTool(actor, { task: taskId, body: 'Tests pass.' });
      const [row] =
        await sql`SELECT via_agent_id, via_token_name FROM comments WHERE id = ${commentId}`;
      expect(row).toEqual({ via_agent_id: tester.agentId, via_token_name: 'CI runner' });
      const read = mcpTools.get_task.output.parse(
        await getTask(actor, mcpTools.get_task.input.parse({ task: taskId })),
      );
      expect(read.comments.items[0]).toMatchObject({
        id: commentId,
        agent: { id: tester.agentId, name: 'Tester' },
        byYou: true,
      });
    });

    it('layers the agent’s role instructions after the workspace’s in initialize', async () => {
      await ok(await request(`workspaces/${workspaceId}`, 'PATCH', { instructions: 'Be brief.' }));
      const planner = await createAgent({
        name: 'Planner',
        subtitle: 'Breaks work down',
        instructions: 'File subtasks.',
      });
      const { secret } = await createToken('Planner laptop', { id: planner.id });
      const body = z
        .object({ result: z.object({ instructions: z.string() }) })
        .parse(await (await initialize(secret)).json());
      const { instructions } = body.result;
      const workspaceAt = instructions.indexOf('Be brief.');
      const roleAt = instructions.indexOf('the agent “Planner” (Breaks work down)');
      expect(workspaceAt).toBeGreaterThan(0);
      expect(roleAt).toBeGreaterThan(workspaceAt);
      expect(instructions.endsWith('File subtasks.')).toBe(true);
    });

    it('pauses an agent: its clients are refused and the @ picker hides it, mentions stay', async () => {
      const pausable = await createToken('Night shift', { name: 'Night agent' });
      expect((await initialize(pausable.secret)).status).toBe(200);
      await ok(await request(`agents/${pausable.agentId}`, 'PATCH', { paused: true }));
      const refused = await initialize(pausable.secret);
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error: string }).error).toContain(
        '“Night agent” is paused',
      );

      const { mentionables } = mentionablesResponseSchema.parse(
        await ok(await request(`workspaces/${workspaceId}/mentionables`)),
      );
      expect(mentionables.find(({ id }) => id === pausable.agentId)).toMatchObject({
        kind: 'agent',
        name: 'Night agent',
        connected: true,
        paused: true,
      });

      await ok(await request(`agents/${pausable.agentId}`, 'PATCH', { paused: false }));
      expect((await initialize(pausable.secret)).status).toBe(200);
    });

    it('moves one connection to another agent, keeping what it wrote before', async () => {
      const source = await createToken('Shared box', { name: 'Builder' });
      const target = await createAgent({ name: 'Shipper' });
      const moved = agentsResponseSchema.parse(
        await ok(await request(`agents/${target.id}/connections/${source.id}`, 'PUT')),
      ).agents;
      expect(find(moved, target.id)!.connections.map(({ id }) => id)).toEqual([source.id]);
      expect(find(moved, source.agentId)!.connections).toEqual([]);
      // Someone else's agent, or a token of another workspace, is out of reach.
      const theirs = agentsResponseSchema.parse(
        await ok(
          await request(`agents?workspaceId=${strangerWorkspace}`, 'GET', undefined, stranger),
        ),
      ).agents[0]!;
      await ok(await request(`agents/${theirs.id}/connections/${source.id}`, 'PUT'), 404);
      // An agent without connections can be deleted; one with them cannot.
      await ok(await request(`agents/${target.id}`, 'DELETE'), 409);
      await ok(await request(`agents/${source.agentId}`, 'DELETE'), 204);
      expect(find(await listAgents(), source.agentId)).toBeUndefined();
    });

    it('merges an agent into another: tokens, attribution and mentions move in one go', async () => {
      const from = await createToken('Old laptop', { name: 'Reviewer bot' });
      const into = await createToken('New laptop', { name: 'Code Reviewer' });
      const actor = {
        userId: owner.id,
        workspaceId,
        viaTokenName: 'Old laptop',
        tokenId: from.id,
        viaAgentId: from.agentId,
        agentName: 'Agent',
        access: 'full' as const,
        projectIds: null,
      };
      const { addCommentTool, updateTaskTool } = await import('../mcp/write');
      const written = await addCommentTool(actor, { task: taskId, body: 'Looks fine.' });
      const [task] = await sql`SELECT title FROM tasks WHERE id = ${taskId}`;
      await updateTaskTool(
        actor,
        mcpTools.update_task.input.parse({
          operationId: uuidv7(),
          task: taskId,
          changes: { title: { before: task!.title as string, after: 'Review the spec again' } },
        }),
      );
      // The owner mentions the old agent, twice in one comment.
      const mentioning = uuidv7();
      const old = mentionLink({ kind: 'agent', id: from.agentId, name: 'Reviewer bot' });
      await ok(
        await request('comments', 'POST', {
          id: mentioning,
          taskId,
          body: paragraph(old, text(' and again '), old),
        }),
        201,
      );

      // Into itself, or by someone else: refused, and nothing changes.
      await ok(
        await request(`agents/${from.agentId}/merge`, 'POST', { intoId: from.agentId }),
        404,
      );
      await ok(
        await request(`agents/${from.agentId}/merge`, 'POST', { intoId: into.agentId }, stranger),
        404,
      );

      const merged = agentSchema.parse(
        await ok(await request(`agents/${from.agentId}/merge`, 'POST', { intoId: into.agentId })),
      );
      expect(merged.id).toBe(into.agentId);
      expect(merged.connections.map(({ id }) => id).sort()).toEqual([from.id, into.id].sort());
      expect(find(await listAgents(), from.agentId)).toBeUndefined();

      const [comment] =
        await sql`SELECT via_agent_id FROM comments WHERE id = ${written.commentId}`;
      expect(comment!.via_agent_id).toBe(into.agentId);
      const history = await sql`SELECT via_agent_id FROM task_activity
      WHERE task_id = ${taskId} AND via_token_id = ${from.id}`;
      expect(history.length).toBeGreaterThan(0);
      for (const entry of history) expect(entry.via_agent_id).toBe(into.agentId);
      const [body] = await sql`SELECT body::text AS text FROM comments WHERE id = ${mentioning}`;
      expect(body!.text).not.toContain(from.agentId);
      expect(body!.text.split(`throw-mention:agent:${into.agentId}`)).toHaveLength(3);
      const feed = await sql`SELECT after_body::text AS text FROM comment_activity
      WHERE comment_id = ${mentioning}`;
      expect(feed[0]!.text).toContain(into.agentId);
      expect(feed[0]!.text).not.toContain(from.agentId);

      // The moved token now acts as the target, so mentions of the old agent are its own.
      const { getTask } = await import('../mcp/read');
      const read = mcpTools.get_task.output.parse(
        await getTask(
          { ...actor, viaAgentId: into.agentId },
          mcpTools.get_task.input.parse({ task: taskId }),
        ),
      );
      const item = read.comments.items.find(({ id }) => id === mentioning)!;
      expect(item.mentions).toEqual([{ kind: 'agent', id: into.agentId, name: 'Code Reviewer' }]);
      expect(item.mentionsYou).toBe(true);
      expect(read.comments.items.find(({ id }) => id === written.commentId)).toMatchObject({
        agent: { id: into.agentId, name: 'Code Reviewer' },
        byYou: true,
      });
    });

    it('offers agents on OAuth consent and connects the app as the chosen one', async () => {
      const redirect = 'https://connector.example/callback';
      const resource = `${origin}/api/mcp`;
      const verifier = 'v'.repeat(43);
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const registered = await app.request(`${origin}/api/oauth/register`, {
        method: 'POST',
        headers: {
          Host: 'localhost:3000',
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_name: 'Example connector',
          redirect_uris: [redirect],
          grant_types: ['authorization_code'],
        }),
      });
      const { client_id } = z.object({ client_id: z.string() }).parse(await registered.json());
      async function pending() {
        const query = new URLSearchParams({
          client_id,
          redirect_uri: redirect,
          code_challenge: challenge,
          code_challenge_method: 'S256',
          resource,
          response_type: 'code',
        });
        const authorized = await app.request(`${origin}/api/oauth/authorize?${query}`, {
          headers: { Host: 'localhost:3000', [API_PROTOCOL_HEADER]: '1' },
        });
        const id = new URL(authorized.headers.get('Location')!).searchParams.get('requestId');
        const cookie = authorized.headers.get('Set-Cookie')!.split(';')[0]!;
        return (path: string, method = 'GET', payload?: unknown) =>
          app.request(`${origin}/api/mcp-oauth/requests/${id}${path}`, {
            method,
            headers: {
              Host: 'localhost:3000',
              [API_PROTOCOL_HEADER]: '1',
              'Content-Type': 'application/json',
              Authorization: `Bearer ${owner.token}`,
              Cookie: cookie,
            },
            body: payload === undefined ? undefined : JSON.stringify(payload),
          });
      }
      const designer = (await listAgents()).find(({ name }) => name === 'Designer')!;
      const call = await pending();
      const consent = oauthConsentSchema.parse(await ok(await call('')));
      expect(consent.agents?.map(({ name }) => name)).toContain('Designer');

      // An agent that is not the person's, or none at all, leaves the request open.
      const theirs = agentsResponseSchema.parse(
        await ok(
          await request(`agents?workspaceId=${strangerWorkspace}`, 'GET', undefined, stranger),
        ),
      ).agents[0]!;
      for (const id of [theirs.id, uuidv7()])
        await ok(
          await call('/approve', 'POST', { workspaceId, name: 'Claude web', agent: { id } }),
          422,
        );
      oauthCallbackSchema.parse(
        await ok(
          await call('/approve', 'POST', {
            workspaceId,
            name: 'Claude web',
            agent: { id: designer.id },
          }),
        ),
      );
      const connections = find(await listAgents(), designer.id)!.connections;
      expect(connections.find(({ name }) => name === 'Claude web')).toMatchObject({
        kind: 'app',
        clientName: 'Example connector',
      });

      // A new agent by name.
      const second = await pending();
      oauthCallbackSchema.parse(
        await ok(
          await second('/approve', 'POST', {
            workspaceId,
            name: 'Claude mobile',
            agent: { name: 'Researcher' },
          }),
        ),
      );
      const researcher = (await listAgents()).find(({ name }) => name === 'Researcher');
      expect(researcher?.connections.map(({ name }) => name)).toEqual(['Claude mobile']);
    });
  },
);

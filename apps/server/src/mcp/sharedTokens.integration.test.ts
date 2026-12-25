import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  agentSchema,
  agentsResponseSchema,
  createMcpTokenResponseSchema,
  mcpTokensResponseSchema,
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
const toolResult = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
  }),
});
const toolList = z.object({
  result: z.object({
    tools: z.array(
      z.object({
        name: z.string(),
        inputSchema: z.object({
          properties: z.record(z.string(), z.unknown()).optional(),
          required: z.array(z.string()).optional(),
        }),
      }),
    ),
  }),
});

type Account = { id: string; token: string };
type Board = { projectId: string; taskId: string; key: string };

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'MCP tokens shared by several agents (THR-237)',
  { timeout: 30_000 },
  () => {
    const database = `throw_shared_tokens_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: Account;
    let stranger: Account;
    let workspaceId: string;
    let site: Board;
    let docs: Board;
    let orchestrator: string;
    let reviewer: string;
    let builder: string;
    let theirs: string;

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
    async function signUp(name: string): Promise<Account> {
      const response = await app.request(`${origin}/api/auth/sign-up/email`, {
        method: 'POST',
        headers: { [API_PROTOCOL_HEADER]: '1', 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({ name, email: `${randomUUID()}@example.com`, password: 'password1' }),
      });
      expect(response.status).toBe(200);
      return {
        ...signupResponse.parse(await response.json()).user,
        token: response.headers.get('set-auth-token')!,
      };
    }
    const memberOf = async (userId: string) =>
      (await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId}`)[0]!
        .workspace_id as string;
    async function board(key: string, name: string): Promise<Board> {
      const projectId = uuidv7();
      const statuses = STARTER_STATUSES.map(() => uuidv7());
      await ok(
        await request('projects', 'POST', {
          id: projectId,
          workspaceId,
          key,
          name,
          color: 'teal',
          icon: null,
          position: `a${key}`,
          statuses: STARTER_STATUSES.map((starter, i) => ({
            ...starter,
            id: statuses[i],
            position: 'a0',
            isDefault: true,
          })),
        }),
        201,
      );
      const taskId = uuidv7();
      await ok(
        await request('tasks', 'POST', {
          id: taskId,
          projectId,
          title: `${name} work`,
          description: null,
          descriptionVersion: null,
          position: 'a0',
          parentId: null,
        }),
        201,
      );
      return { projectId, taskId, key: `${key}-1` };
    }
    async function agent(name: string, fields: object = {}, as = owner) {
      const made = agentSchema.parse(
        await ok(
          await request(
            'agents',
            'POST',
            {
              workspaceId: as === owner ? workspaceId : await memberOf(as.id),
              name,
              ...fields,
            },
            as,
          ),
          201,
        ),
      );
      return made.id;
    }
    async function token(fields: object, status = 201) {
      const body = await ok(
        await request('mcp-tokens', 'POST', { workspaceId, name: 'Harness', ...fields }),
        status,
      );
      if (status !== 201) return null;
      const made = createMcpTokenResponseSchema.parse(body);
      return { secret: made.token, id: made.metadata.id, grant: made.agentGrant! };
    }
    async function grants() {
      return mcpTokensResponseSchema.parse(await ok(await request('mcp-tokens'))).agentGrants;
    }
    const grantOf = async (tokenId: string) =>
      (await grants()).find((grant) => grant.tokenId === tokenId);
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
    async function call(secret: string, name: string, args: object = {}) {
      const response = await mcp(secret, 'tools/call', { name, arguments: args });
      expect(response.status).toBe(200);
      const { result } = toolResult.parse(await response.json());
      return {
        error: result.isError ? result.content[0]!.text : null,
        // biome-ignore lint/suspicious/noExplicitAny: test reads of tool output
        data: (result.structuredContent ?? {}) as any,
      };
    }
    async function tools(secret: string) {
      const response = await mcp(secret, 'tools/list');
      expect(response.status).toBe(200);
      return toolList.parse(await response.json()).result.tools;
    }
    const instructions = async (secret: string) => {
      const response = await mcp(secret, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'Harness', version: '1.0.0' },
      });
      return z
        .object({ result: z.object({ instructions: z.string() }) })
        .parse(await response.json()).result.instructions;
    };
    const keys = (data: { items: { key: string }[] }) => data.items.map(({ key }) => key).sort();
    const commentNote = (secret: string, body: string, asAgent?: string, task = site.taskId) =>
      call(secret, 'add_comment', {
        operationId: uuidv7(),
        task,
        body,
        ...(asAgent ? { asAgent } : {}),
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
      owner = await signUp('Owner');
      stranger = await signUp('Stranger');
      workspaceId = await memberOf(owner.id);
      site = await board('SITE', 'Site');
      docs = await board('DOC', 'Docs');
      orchestrator = await agent('Orchestrator', {
        subtitle: 'Plans the work',
        instructions: 'Split work into slices.',
      });
      reviewer = await agent('Reviewer', { instructions: 'Review every PR.' });
      builder = await agent('Builder');
      theirs = await agent('Orchestrator', {}, stranger);
    }, 60_000);
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    it('leaves a pinned token’s tools and grant as they were', async () => {
      const pinned = (await token({ name: 'Laptop', agent: { id: builder } }))!;
      expect(pinned.grant).toEqual({
        tokenId: pinned.id,
        agentScope: 'pinned',
        agentId: builder,
        allowedAgentIds: [],
      });
      const listed = await tools(pinned.secret);
      expect(listed.map(({ name }) => name)).not.toContain('list_agents');
      for (const tool of listed)
        expect(tool.inputSchema.properties ?? {}).not.toHaveProperty('asAgent');
      // An older client that names no agent still gets the agent named as its token.
      const named = (await token({ name: 'Old client' }))!;
      expect(named.grant.agentScope).toBe('pinned');
      expect(named.grant.agentId).not.toBeNull();
    });

    it('makes shared tokens only from the owner’s agents in the workspace', async () => {
      const shared = (await token({
        agentScope: 'selected',
        allowedAgentIds: [reviewer, orchestrator, reviewer.toUpperCase()],
      }))!;
      expect(shared.grant).toEqual({
        tokenId: shared.id,
        agentScope: 'selected',
        agentId: null,
        // Listed by name.
        allowedAgentIds: [orchestrator, reviewer],
      });
      expect(await grantOf(shared.id)).toEqual(shared.grant);
      // Another person's agent, a default outside the list, or a pinned token with no agent.
      await token({ agentScope: 'selected', allowedAgentIds: [reviewer, theirs] }, 422);
      await token({ agentScope: 'all', agent: { id: theirs } }, 422);
      await token(
        { agentScope: 'selected', allowedAgentIds: [reviewer], agent: { id: orchestrator } },
        400,
      );
      await token({ agentScope: 'pinned', agent: null }, 400);
      await token({ agentScope: 'all', allowedAgentIds: [reviewer] }, 400);
      await token({ agentScope: 'selected' }, 400);
      expect(
        await sql`SELECT 1 FROM mcp_tokens WHERE agent_scope <> 'pinned' AND id <> ${shared.id}`,
      ).toHaveLength(0);
    });

    it('asks for asAgent without a default, and lists the token’s agents', async () => {
      const shared = (await token({
        agentScope: 'selected',
        allowedAgentIds: [orchestrator, reviewer],
      }))!;
      const listed = await tools(shared.secret);
      expect(listed.map(({ name }) => name)).toContain('list_agents');
      const getTask = listed.find(({ name }) => name === 'get_task')!;
      expect(getTask.inputSchema.properties).toHaveProperty('asAgent');

      // Without a default the schema itself asks for it, so clients see it is required.
      expect(getTask.inputSchema.required).toContain('asAgent');
      const missing = await call(shared.secret, 'list_projects', {});
      expect(missing.error).toContain('pass asAgent');
      expect(missing.error).toContain('list_agents');
      const unknown = await call(shared.secret, 'list_projects', { asAgent: 'Builder' });
      expect(unknown.error).toContain('cannot act as “Builder”');
      expect(unknown.error).toContain('“Orchestrator”, “Reviewer”');

      const { data, error } = await call(shared.secret, 'list_agents');
      expect(error).toBeNull();
      expect(data).toEqual({
        defaultAgentId: null,
        agents: [
          {
            id: orchestrator,
            name: 'Orchestrator',
            subtitle: 'Plans the work',
            color: null,
            icon: null,
            paused: false,
            access: 'full',
            projectScope: 'all',
            projectIds: null,
            instructions: 'Split work into slices.',
          },
          {
            id: reviewer,
            name: 'Reviewer',
            subtitle: null,
            color: null,
            icon: null,
            paused: false,
            access: 'full',
            projectScope: 'all',
            projectIds: null,
            instructions: 'Review every PR.',
          },
        ],
      });

      // Not on the list, another person's, or unknown.
      for (const asAgent of ['Builder', builder, theirs, 'Nobody']) {
        const refused = await call(shared.secret, 'list_projects', { asAgent });
        expect(refused.error).toContain('cannot act as');
        expect(refused.error).toContain('“Orchestrator”, “Reviewer”');
      }
      // A name in any case, or an id.
      for (const asAgent of ['reviewer', ' Reviewer ', orchestrator.toUpperCase()]) {
        const read = await call(shared.secret, 'list_projects', { asAgent });
        expect(read.error).toBeNull();
        expect(keys(read.data)).toEqual(['DOC', 'SITE']);
      }
    });

    it('checks each call’s agent for its pause, tier and projects', async () => {
      const limited = await agent('Limited');
      const full = await agent('Full');
      await ok(
        await request(`agents/${limited}`, 'PATCH', {
          access: 'read_comment',
          projectIds: [site.projectId],
        }),
      );
      const shared = (await token({ agentScope: 'all', agent: { id: full } }))!;

      const narrow = await call(shared.secret, 'list_projects', { asAgent: 'Limited' });
      expect(keys(narrow.data)).toEqual(['SITE']);
      expect(keys((await call(shared.secret, 'list_projects', {})).data)).toEqual(['DOC', 'SITE']);
      const task = { operationId: uuidv7(), projectId: site.projectId, title: 'From the harness' };
      const refused = await call(shared.secret, 'create_task', { ...task, asAgent: 'Limited' });
      expect(refused.error).toContain('“Limited” has Read & comment access');
      expect((await call(shared.secret, 'create_task', task)).error).toBeNull();
      const elsewhere = await call(shared.secret, 'get_task', {
        task: docs.taskId,
        asAgent: 'Limited',
      });
      expect(elsewhere.error).toContain('not found in the projects the agent “Limited” can reach');

      // Pausing one agent refuses its calls, not the connection or the others.
      await ok(await request(`agents/${limited}`, 'PATCH', { paused: true }));
      const paused = await call(shared.secret, 'list_projects', { asAgent: 'Limited' });
      expect(paused.error).toContain('“Limited” is paused');
      expect((await call(shared.secret, 'list_projects', {})).error).toBeNull();
      expect((await call(shared.secret, 'list_agents')).data.agents).toContainEqual(
        expect.objectContaining({ id: limited, paused: true }),
      );
      // A paused default leaves the other agents to be named.
      await ok(await request(`agents/${full}`, 'PATCH', { paused: true }));
      expect((await call(shared.secret, 'list_projects', {})).error).toContain('“Full” is paused');
      expect(
        (await call(shared.secret, 'list_projects', { asAgent: 'Orchestrator' })).error,
      ).toBeNull();
      await ok(await request(`agents/${full}`, 'PATCH', { paused: false }));
      await ok(await request(`agents/${limited}`, 'PATCH', { paused: false }));
    });

    it('follows the agent each call acts as through comments, mentions and changes', async () => {
      const shared = (await token({
        name: 'Two hats',
        agentScope: 'selected',
        allowedAgentIds: [orchestrator, reviewer],
      }))!;
      const start = async (asAgent: string) =>
        (await call(shared.secret, 'list_changes', { asAgent })).data.cursor as string;
      const reviewerCursor = await start('Reviewer');
      const orchestratorCursor = await start('Orchestrator');

      const asked = await commentNote(shared.secret, 'Please review, @Reviewer', 'Orchestrator');
      expect(asked.error).toBeNull();
      const [row] = await sql`SELECT via_agent_id, via_token_name, via_token_id FROM comments
        WHERE id = ${asked.data.commentId}`;
      expect(row).toMatchObject({
        via_agent_id: orchestrator,
        via_token_name: 'Two hats',
        via_token_id: shared.id,
      });
      const [logged] = await sql`SELECT via_agent_id FROM comment_activity
        WHERE comment_id = ${asked.data.commentId}`;
      expect(logged!.via_agent_id).toBe(orchestrator);

      const read = async (asAgent: string) =>
        (
          await call(shared.secret, 'get_task', { task: site.taskId, asAgent })
        ).data.comments.items.find(({ id }: { id: string }) => id === asked.data.commentId);
      expect(await read('Reviewer')).toMatchObject({
        agent: { id: orchestrator, name: 'Orchestrator' },
        byYou: false,
        mentionsYou: true,
      });
      expect(await read('Orchestrator')).toMatchObject({ byYou: true, mentionsYou: false });

      // The token's other agent wrote it, so the reviewer is not left out of its own token.
      const mentioned = await call(shared.secret, 'list_changes', {
        since: reviewerCursor,
        mentionedOnly: true,
        asAgent: 'Reviewer',
      });
      expect(mentioned.data.changes).toEqual([
        expect.objectContaining({
          entity: expect.objectContaining({ id: asked.data.commentId }),
          comment: expect.objectContaining({ mentionsYou: true }),
        }),
      ]);
      // The orchestrator's own writes are left out unless it asks for them.
      const own = await call(shared.secret, 'list_changes', {
        since: orchestratorCursor,
        asAgent: 'Orchestrator',
      });
      expect(own.data.changes).toEqual([]);
      const included = await call(shared.secret, 'list_changes', {
        since: orchestratorCursor,
        includeOwn: true,
        asAgent: 'Orchestrator',
      });
      expect(included.data.changes).toHaveLength(1);

      // The reviewer answers; the orchestrator follows it through the same token.
      const reply = await call(shared.secret, 'add_comment', {
        operationId: uuidv7(),
        task: site.taskId,
        body: 'Looks good, @Orchestrator',
        replyToId: asked.data.commentId,
        asAgent: 'Reviewer',
      });
      expect(reply.error).toBeNull();
      const answered = await call(shared.secret, 'list_changes', {
        since: orchestratorCursor,
        mentionedOnly: true,
        asAgent: 'Orchestrator',
      });
      expect(
        answered.data.changes.map(({ entity }: { entity: { id: string } }) => entity.id),
      ).toEqual([reply.data.commentId]);

      // A page cursor belongs to the agent that read it.
      const page = await call(shared.secret, 'list_changes', {
        since: reviewerCursor,
        includeOwn: true,
        limit: 1,
        asAgent: 'Reviewer',
      });
      expect(page.data.hasMore).toBe(true);
      const swapped = await call(shared.secret, 'list_changes', {
        since: page.data.cursor,
        includeOwn: true,
        limit: 1,
        asAgent: 'Orchestrator',
      });
      expect(swapped.error).toContain('cursor_invalid');
    });

    it('keeps each agent’s reactions its own on a shared token, through a merge', async () => {
      const first = await agent('Acker');
      const second = await agent('Nodder');
      const shared = (await token({
        agentScope: 'selected',
        allowedAgentIds: [first, second],
      }))!;
      const note = await commentNote(shared.secret, 'Ready for a look', 'Acker');
      const commentId = note.data.commentId as string;
      const react = (asAgent: string, emoji = '👀') =>
        call(shared.secret, 'add_comment_reaction', { commentId, emoji, asAgent });
      const groups = async (asAgent: string) =>
        (
          await call(shared.secret, 'get_task', { task: site.taskId, asAgent })
        ).data.comments.items.find(({ id }: { id: string }) => id === commentId).reactions;

      expect((await react('Nodder')).data.outcome).toBe('added');
      // The token's other agent has not reacted, and adds its own rather than finding Nodder's.
      expect(await groups('Acker')).toEqual([
        expect.objectContaining({ emoji: '👀', count: 1, byYou: false }),
      ]);
      expect((await react('Acker')).data.outcome).toBe('added');
      expect((await react('Acker')).data.outcome).toBe('existing');
      const [eyes] = await groups('Nodder');
      expect(eyes).toMatchObject({ count: 2, byYou: true });
      expect(eyes.reactors.map(({ agent }: { agent: { name: string } }) => agent.name)).toEqual([
        'Nodder',
        'Acker',
      ]);
      // Removing takes only the calling agent's.
      const removed = await call(shared.secret, 'remove_comment_reaction', {
        commentId,
        emoji: '👀',
        asAgent: 'Nodder',
      });
      expect(removed.data.outcome).toBe('removed');
      expect(await groups('Acker')).toEqual([expect.objectContaining({ count: 1, byYou: true })]);

      // A merge moves the reactions over, folding an emoji both held into one.
      await react('Nodder');
      await react('Nodder', '👍');
      await ok(await request(`agents/${second}/merge`, 'POST', { intoId: first }));
      const merged = await sql`SELECT emoji, via_agent_id FROM comment_reactions
        WHERE comment_id = ${commentId} ORDER BY emoji`;
      expect(merged.map(({ emoji, via_agent_id }) => [emoji, via_agent_id])).toEqual([
        ['👀', first],
        ['👍', first],
      ]);
    });

    it('wakes one agent’s mention webhook for the token’s other agent, not for itself', async () => {
      const shared = (await token({
        agentScope: 'selected',
        allowedAgentIds: [orchestrator, reviewer],
        agent: { id: orchestrator },
      }))!;
      const hook = z.object({ webhook: z.object({ id: z.string() }) }).parse(
        await ok(
          await request('webhooks', 'POST', {
            workspaceId,
            name: 'Wake the reviewer',
            url: 'https://example.com/hook',
            ignoreTokenWrites: false,
            mentionAgentId: reviewer,
          }),
          201,
        ),
      ).webhook;
      const deliveries = async () =>
        (await sql`SELECT 1 FROM webhook_deliveries WHERE webhook_id = ${hook.id}`).length;
      // The default agent, the orchestrator, asks the reviewer.
      expect((await commentNote(shared.secret, 'Your turn, @Reviewer')).error).toBeNull();
      expect(await deliveries()).toBe(1);
      // The reviewer mentioning itself through the same token wakes nothing.
      expect((await commentNote(shared.secret, 'Noted, @Reviewer', 'Reviewer')).error).toBeNull();
      expect(await deliveries()).toBe(1);
      await sql`DELETE FROM webhooks WHERE id = ${hook.id}`;
    });

    it('wakes and lists replies to one agent’s comments from the token’s other agent, not itself (THR-251)', async () => {
      const shared = (await token({
        agentScope: 'selected',
        allowedAgentIds: [orchestrator, reviewer],
        agent: { id: orchestrator },
      }))!;
      const hook = z.object({ webhook: z.object({ id: z.string() }) }).parse(
        await ok(
          await request('webhooks', 'POST', {
            workspaceId,
            name: 'Wake the reviewer on replies',
            url: 'https://example.com/hook',
            ignoreTokenWrites: false,
            mentionAgentId: reviewer,
          }),
          201,
        ),
      ).webhook;
      const deliveries = async () =>
        (await sql`SELECT 1 FROM webhook_deliveries WHERE webhook_id = ${hook.id}`).length;
      const cursor = (await call(shared.secret, 'list_changes', { asAgent: 'Reviewer' })).data
        .cursor as string;
      const note = await commentNote(shared.secret, 'Reviewed, two nits', 'Reviewer');
      const replyAs = async (asAgent: string, body: string) => {
        const written = await call(shared.secret, 'add_comment', {
          operationId: uuidv7(),
          task: site.taskId,
          body,
          replyToId: note.data.commentId,
          asAgent,
        });
        expect(written.error).toBeNull();
        return written.data.commentId as string;
      };
      // The reviewer following up its own comment through the token wakes nothing.
      const own = await replyAs('Reviewer', 'One more nit');
      expect(await deliveries()).toBe(0);
      // The orchestrator answering it through the same token does, without a mention.
      const answer = await replyAs('Orchestrator', 'Both fixed');
      expect(await deliveries()).toBe(1);

      const listed = await call(shared.secret, 'list_changes', {
        since: cursor,
        mentionedOnly: true,
        includeOwn: true,
        asAgent: 'Reviewer',
      });
      expect(listed.data.changes).toEqual([
        expect.objectContaining({
          entity: expect.objectContaining({ id: answer }),
          comment: expect.objectContaining({ mentionsYou: false, repliesToYou: true }),
        }),
      ]);
      const items = async (asAgent: string) =>
        new Map(
          (
            await call(shared.secret, 'get_task', { task: site.taskId, asAgent })
          ).data.comments.items.map(
            ({ id, repliesToYou }: { id: string; repliesToYou: boolean }) => [id, repliesToYou],
          ),
        );
      const forReviewer = await items('Reviewer');
      expect([forReviewer.get(own), forReviewer.get(answer)]).toEqual([false, true]);
      // The orchestrator did not write the comment both replied to.
      const forOrchestrator = await items('Orchestrator');
      expect([forOrchestrator.get(own), forOrchestrator.get(answer)]).toEqual([false, false]);
      await sql`DELETE FROM webhooks WHERE id = ${hook.id}`;
    });

    it('tells a shared token’s client its agents on connecting', async () => {
      const latecomer = await agent('Latecomer', { subtitle: 'Joins later' });
      await ok(
        await request(`agents/${latecomer}`, 'PATCH', {
          access: 'contributor',
          projectIds: [site.projectId],
        }),
      );
      const everyone = (await token({ agentScope: 'all', agent: { id: orchestrator } }))!;
      const text = await instructions(everyone.secret);
      expect(text).toContain('shared by several agents');
      expect(text).toContain('or leave it out to act as “Orchestrator”, the default');
      expect(text).toContain(
        '- “Orchestrator” (Plans the work): Full access, in every project. The default.',
      );
      expect(text).toContain(
        '- “Latecomer” (Joins later): Contributor access, in only SITE (Site).',
      );
      expect(text).toContain('list_agents');
      // Role instructions come with list_agents, and another person's agents never appear.
      expect(text).not.toContain('Split work into slices.');
      expect(text.match(/“Orchestrator”/g)).toHaveLength(2);

      // Without asAgent a call acts as the default; an agent made later is reachable at once.
      const plain = await commentNote(everyone.secret, 'Default voice');
      const [row] = await sql`SELECT via_agent_id FROM comments WHERE id = ${plain.data.commentId}`;
      expect(row!.via_agent_id).toBe(orchestrator);
      const lateAgent = await agent('Later still');
      expect(
        (await call(everyone.secret, 'list_projects', { asAgent: 'later still' })).error,
      ).toBeNull();
      expect((await call(everyone.secret, 'list_agents')).data.agents).toContainEqual(
        expect.objectContaining({ id: lateAgent }),
      );

      // Without a default, the instructions say every call names one.
      const noDefault = (await token({ agentScope: 'all' }))!;
      const bare = await instructions(noDefault.secret);
      expect(bare).toContain('pass asAgent with the agent’s name or id on every call.');
      expect(bare).not.toContain('The default.');
    });

    it('changes a token’s agents with PATCH, from its next call', async () => {
      const made = (await token({ name: 'Converted', agent: { id: builder } }))!;
      const patch = async (fields: object, status = 200) =>
        ok(await request(`mcp-tokens/${made.id}`, 'PATCH', fields), status);

      await patch({
        agentScope: 'selected',
        allowedAgentIds: [builder, reviewer],
        agent: { id: builder },
      });
      expect(await grantOf(made.id)).toEqual({
        tokenId: made.id,
        agentScope: 'selected',
        agentId: builder,
        allowedAgentIds: [builder, reviewer],
      });
      expect((await tools(made.secret)).map(({ name }) => name)).toContain('list_agents');
      const acted = await commentNote(made.secret, 'As the default');
      const [row] = await sql`SELECT via_agent_id FROM comments WHERE id = ${acted.data.commentId}`;
      expect(row!.via_agent_id).toBe(builder);

      // A rename leaves the agents alone, and a grant needs its scope and the owner's agents.
      await patch({ name: 'Converted laptop' });
      expect((await grantOf(made.id))?.agentScope).toBe('selected');
      await patch({ allowedAgentIds: [reviewer] }, 400);
      await patch({ agentScope: 'selected', allowedAgentIds: [theirs] }, 422);
      await ok(await request(`mcp-tokens/${made.id}`, 'PATCH', { name: 'Theirs' }, stranger), 404);

      // Settings → Agents moves pinned connections only.
      await ok(await request(`agents/${orchestrator}/connections/${made.id}`, 'PUT'), 409);

      await patch({ agentScope: 'pinned', agent: { id: reviewer } });
      expect(await grantOf(made.id)).toEqual({
        tokenId: made.id,
        agentScope: 'pinned',
        agentId: reviewer,
        allowedAgentIds: [],
      });
      expect(await sql`SELECT 1 FROM mcp_token_agents WHERE token_id = ${made.id}`).toHaveLength(0);
      const listed = await tools(made.secret);
      expect(listed.map(({ name }) => name)).not.toContain('list_agents');
    });

    it('keeps shared tokens through an agent’s deletion and merge', async () => {
      const first = await agent('First');
      const second = await agent('Second');
      const third = await agent('Third');
      const selected = (await token({
        agentScope: 'selected',
        allowedAgentIds: [first, second],
        agent: { id: first },
      }))!;
      const everyone = (await token({ agentScope: 'all', agent: { id: first } }))!;
      const pinned = (await token({ agent: { id: third } }))!;

      // An agent no token is pinned to goes, leaving shared tokens without it.
      await ok(await request(`agents/${first}`, 'DELETE'), 204);
      expect(await grantOf(selected.id)).toMatchObject({
        agentId: null,
        allowedAgentIds: [second],
      });
      expect(await grantOf(everyone.id)).toMatchObject({ agentScope: 'all', agentId: null });
      expect(
        (await call(selected.secret, 'list_projects', { asAgent: 'Second' })).error,
      ).toBeNull();
      // One a token is pinned to stays until it is moved, revoked or merged.
      await ok(await request(`agents/${third}`, 'DELETE'), 409);

      // Merging repoints allowlists and defaults, without duplicates.
      const both = (await token({
        agentScope: 'selected',
        allowedAgentIds: [second, third],
        agent: { id: second },
      }))!;
      await ok(await request(`agents/${second}/merge`, 'POST', { intoId: third }));
      expect(await grantOf(both.id)).toMatchObject({ agentId: third, allowedAgentIds: [third] });
      expect(await grantOf(selected.id)).toMatchObject({ agentId: null, allowedAgentIds: [third] });
      expect(await grantOf(pinned.id)).toMatchObject({ agentScope: 'pinned', agentId: third });

      // Settings lists pinned tokens as the agent's connections and shared ones apart.
      const listed = agentsResponseSchema
        .parse(await ok(await request(`agents?workspaceId=${workspaceId}`)))
        .agents.find(({ id }) => id === third)!;
      expect(listed.connections.map(({ id }) => id)).toEqual([pinned.id]);
      expect(
        listed.sharedConnections.map(({ id, agentScope, isDefault }) => ({
          id,
          agentScope,
          isDefault,
        })),
      ).toEqual(
        expect.arrayContaining([
          { id: selected.id, agentScope: 'selected', isDefault: false },
          { id: everyone.id, agentScope: 'all', isDefault: false },
          { id: both.id, agentScope: 'selected', isDefault: true },
        ]),
      );

      // Deleting it directly takes the tokens pinned to it and leaves the shared ones.
      const { db } = await import('../db/client');
      const { deleteAgent } = await import('../lib/agents');
      await db.transaction((tx) => deleteAgent(tx, third));
      expect(await sql`SELECT 1 FROM mcp_tokens WHERE id = ${pinned.id}`).toHaveLength(0);
      expect(await grantOf(both.id)).toMatchObject({ agentId: null, allowedAgentIds: [] });
      const empty = await call(both.secret, 'list_projects', { asAgent: 'Third' });
      expect(empty.error).toContain('This connection can act as: none.');
      // The database refuses a pinned token without its agent.
      await expect(
        sql`UPDATE mcp_tokens SET agent_scope = 'pinned' WHERE id = ${both.id}`,
      ).rejects.toThrow(/mcp_tokens_pinned_agent_check/);
    });

    it('edits a sibling role only within a shared grant and with access to every project', async () => {
      const lead = await agent('Lead writer');
      const critic = await agent('Critic');
      await ok(await request(`agents/${critic}`, 'PATCH', { access: 'read_comment' }));
      const pinned = (await token({ agent: { id: lead } }))!;
      const selected = (await token({ agentScope: 'selected', allowedAgentIds: [lead, critic] }))!;
      const everyone = (await token({ agentScope: 'all', agent: { id: lead } }))!;
      const tool = 'update_agent_instructions';
      const edit = { operationId: uuidv7(), before: null, after: 'Check the tests.' };
      expect((await call(pinned.secret, tool, { ...edit, agent: critic })).error).toContain(
        'pinned token',
      );
      const requestEdit = { ...edit, asAgent: lead, agent: 'critic' };
      expect((await call(selected.secret, tool, requestEdit)).data).toMatchObject({
        outcome: 'applied',
        current: { id: critic, name: 'Critic', instructions: edit.after },
      });
      expect((await call(selected.secret, 'list_agents')).data.agents).toContainEqual(
        expect.objectContaining({ id: critic, access: 'read_comment', instructions: edit.after }),
      );
      const outside = await agent('Outside');
      expect(
        (
          await call(selected.secret, tool, {
            ...requestEdit,
            agent: outside,
            operationId: uuidv7(),
          })
        ).error,
      ).toContain('cannot act as');
      expect((await call(everyone.secret, tool, { ...edit, agent: outside })).data.current.id).toBe(
        outside,
      );

      // A scoped agent may still edit itself, but cannot replay a previous sibling edit.
      await ok(await request(`agents/${lead}`, 'PATCH', { projectIds: [site.projectId] }));
      expect((await call(selected.secret, tool, requestEdit)).error).toContain(
        'needs every project',
      );
      expect(
        (
          await call(everyone.secret, tool, {
            ...edit,
            operationId: uuidv7(),
            agent: orchestrator,
          })
        ).error,
      ).toContain('needs every project');
      const own = { ...edit, operationId: uuidv7() };
      expect((await call(everyone.secret, tool, own)).data.current.id).toBe(lead);
      expect((await call(everyone.secret, tool, { ...own, asAgent: builder })).error).toContain(
        'already used',
      );

      await ok(await request(`agents/${lead}`, 'PATCH', { projectIds: null }));
      await ok(
        await request(`mcp-tokens/${selected.id}`, 'PATCH', {
          agentScope: 'selected',
          allowedAgentIds: [lead],
        }),
      );
      expect((await call(selected.secret, tool, requestEdit)).error).toContain('cannot act as');
    });

    it('keeps even an all-agents token within its owner and workspace', async () => {
      const otherUser = uuidv7();
      const otherWorkspace = uuidv7();
      const elsewhere = await memberOf(stranger.id);
      await sql`INSERT INTO agents (id, user_id, workspace_id, name) VALUES
        (${otherUser}, ${stranger.id}, ${workspaceId}, 'Other user'),
        (${otherWorkspace}, ${owner.id}, ${elsewhere}, 'Other workspace')`;
      const shared = (await token({ agentScope: 'all', agent: { id: orchestrator } }))!;
      for (const target of [otherUser, otherWorkspace, 'Other user', 'Other workspace']) {
        const result = await call(shared.secret, 'update_agent_instructions', {
          operationId: uuidv7(),
          agent: target,
          before: null,
          after: 'Outside',
        });
        expect(result.error).toContain('cannot act as');
      }
      expect(await sql`SELECT id FROM agents WHERE instructions = 'Outside'`).toHaveLength(0);
    });

    it('pins a token by the name it has once locked, and leaves nothing of a revoked one', async () => {
      const { updateToken } = await import('../lib/mcpTokens');
      const agentNamed = async (name: string) =>
        sql`SELECT id FROM agents WHERE workspace_id = ${workspaceId} AND name = ${name}`;
      // Pins a shared token to the agent named as it, while another transaction holds the
      // token and renames or revokes it before letting go.
      async function raced(name: string, meanwhile: (tx: postgres.TransactionSql) => unknown) {
        const made = (await token({ name, agentScope: 'all' }))!;
        let update: ReturnType<typeof updateToken> | undefined;
        await sql.begin(async (tx) => {
          await tx`SELECT 1 FROM mcp_tokens WHERE id = ${made.id} FOR UPDATE`;
          update = updateToken(owner.id, made.id, {
            kind: 'token',
            grant: { agentScope: 'pinned' },
          });
          // Until the update waits on the token's lock, having made the agent it read.
          for (let waited = 0; waited < 100; waited++) {
            const [row] = await sql`SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query ILIKE '%for update%'`;
            if (row?.waiting) break;
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          await meanwhile(tx);
        });
        return { made, result: await update! };
      }

      const renamed = await raced(
        'Racer',
        (tx) => tx`UPDATE mcp_tokens SET name = 'Racer renamed' WHERE name = 'Racer'`,
      );
      expect(renamed.result).toMatchObject({ name: 'Racer renamed' });
      const [pinned] = await agentNamed('Racer renamed');
      expect(await grantOf(renamed.made.id)).toMatchObject({
        agentScope: 'pinned',
        agentId: pinned!.id,
      });
      expect(await agentNamed('Racer')).toHaveLength(0);

      const revoked = await raced(
        'Revoked racer',
        (tx) => tx`DELETE FROM mcp_tokens WHERE name = 'Revoked racer'`,
      );
      expect(revoked.result).toBeNull();
      expect(await agentNamed('Revoked racer')).toHaveLength(0);
    });
  },
);

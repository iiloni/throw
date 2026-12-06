import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, mcpTools, mentionLink, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const body = (...content: (string | object)[]) => [
  {
    type: 'paragraph',
    content: content.map((part) => (typeof part === 'string' ? text(part) : part)),
  },
];

// Run inside the worktree stack. Each suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'comment replies and mentions against Postgres',
  {
    timeout: 30_000,
  },
  () => {
    const database = `throw_replies_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: { id: string; token: string };
    let stranger: { id: string; token: string };
    let workspaceId: string;
    let projectId: string;
    let taskId: string;
    let otherTaskId: string;
    let commentId: string;
    const tokens = new Map<string, string>();

    function request(path: string, method = 'GET', payload?: unknown, as = owner) {
      return app.request(`http://localhost:3000/api/${path}`, {
        method,
        headers: {
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
          Origin: 'http://localhost:3000',
          Authorization: `Bearer ${as.token}`,
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
    }
    async function ok(response: Response, status = 200) {
      expect(response.status, await response.clone().text()).toBe(status);
      return response.json() as Promise<Record<string, unknown>>;
    }
    async function signUp(name: string) {
      const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
        method: 'POST',
        headers: {
          [API_PROTOCOL_HEADER]: '1',
          'Content-Type': 'application/json',
          Origin: 'http://localhost:3000',
        },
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
    async function createTask(title: string) {
      const id = uuidv7();
      await ok(
        await request('tasks', 'POST', {
          id,
          projectId,
          title,
          description: null,
          descriptionVersion: null,
          position: 'a0',
          parentId: null,
        }),
        201,
      );
      return id;
    }
    const comment = (
      written: string | ReturnType<typeof body>,
      replyToId?: string | null,
      on = taskId,
      id = uuidv7(),
    ) =>
      request('comments', 'POST', {
        id,
        taskId: on,
        body: typeof written === 'string' ? body(written) : written,
        ...(replyToId === undefined ? {} : { replyToId }),
      });
    async function replyOf(id: string) {
      const [row] = await sql`SELECT reply_to_id FROM comments WHERE id = ${id}`;
      return row?.reply_to_id as string | null | undefined;
    }
    const agent = (name = 'Throw Orchestrator') => ({
      userId: owner.id,
      workspaceId,
      viaTokenName: name,
      tokenId: tokens.get(name)!,
    });
    async function connect(name: string) {
      const made = await ok(await request('mcp-tokens', 'POST', { name, workspaceId }), 201);
      const id = (made.metadata as { id: string }).id;
      tokens.set(name, id);
      return id;
    }
    async function agentId(name: string) {
      const [row] = await sql`SELECT agent_id FROM mcp_tokens WHERE id = ${tokens.get(name)!}`;
      return row!.agent_id as string;
    }
    const mentionOf = async (name: string) =>
      mentionLink({ kind: 'agent', id: await agentId(name), name });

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
      workspaceId = (
        await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
      )[0]!.workspace_id;
      projectId = uuidv7();
      const ids = STARTER_STATUSES.map(() => uuidv7());
      await ok(
        await request('projects', 'POST', {
          id: projectId,
          workspaceId,
          key: 'REP',
          name: 'Replies',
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
      for (const name of ['Throw Orchestrator', 'Throw', 'T3 Code']) await connect(name);
    }, 60_000);
    beforeEach(async () => {
      taskId = await createTask('Talk it over');
      otherTaskId = await createTask('Something else');
      commentId = uuidv7();
      await ok(await comment('Can you look at the sync?', undefined, taskId, commentId), 201);
    });
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    it('writes a reply to a comment on the same task, and replays it safely', async () => {
      const id = uuidv7();
      expect((await ok(await comment('On it', commentId, taskId, id), 201)).txid).toEqual(
        expect.any(Number),
      );
      expect(await ok(await comment('On it', commentId, taskId, id))).toEqual({ txid: null });
      expect(await replyOf(id)).toBe(commentId);
      // A plain comment, and one that says so outright.
      const plain = uuidv7();
      await ok(await comment('Also', null, taskId, plain), 201);
      expect(await replyOf(plain)).toBeNull();
    });

    it('refuses a reply to another task’s comment, or one out of reach', async () => {
      const id = uuidv7();
      await ok(await comment('Wrong place', commentId, otherTaskId, id), 422);
      expect(await replyOf(id)).toBeUndefined();
      // Not a member: the task itself is out of reach.
      await ok(
        await request(
          'comments',
          'POST',
          {
            id: uuidv7(),
            taskId,
            body: body('Hi'),
            replyToId: commentId,
          },
          stranger,
        ),
        404,
      );
      await ok(await comment('Bad id', 'not-a-uuid'), 400);
    });

    it('keeps a reply whose comment was deleted before it arrived, as a plain comment', async () => {
      await ok(await request(`comments/${commentId}`, 'DELETE'));
      const id = uuidv7();
      await ok(await comment('Queued offline', commentId, taskId, id), 201);
      expect(await replyOf(id)).toBeNull();
    });

    it('turns replies into plain comments when their comment is deleted', async () => {
      const first = uuidv7();
      const second = uuidv7();
      await ok(await comment('One', commentId, taskId, first), 201);
      await ok(await comment('Two', first, taskId, second), 201);
      await ok(await request(`comments/${commentId}`, 'DELETE'));
      expect(await replyOf(first)).toBeNull();
      expect(await replyOf(second)).toBe(first);
    });

    it('lists who comments can mention to members only', async () => {
      const listed = await ok(await request(`workspaces/${workspaceId}/mentionables`));
      expect(listed).toEqual({
        mentionables: [
          { kind: 'person', id: owner.id, name: 'Itai', connected: true },
          { kind: 'agent', id: await agentId('T3 Code'), name: 'T3 Code', connected: true },
          { kind: 'agent', id: await agentId('Throw'), name: 'Throw', connected: true },
          {
            kind: 'agent',
            id: await agentId('Throw Orchestrator'),
            name: 'Throw Orchestrator',
            connected: true,
          },
        ],
      });
      await ok(
        await request(`workspaces/${workspaceId}/mentionables`, 'GET', undefined, stranger),
        404,
      );
    });

    it('keeps an agent across its tokens, and joins a new token of its name to it', async () => {
      const first = await agentId('Throw');
      const again = await connect('Throw');
      expect(await agentId('Throw')).toBe(first);
      const revoke = async (id: string) =>
        expect((await request(`mcp-tokens/${id}`, 'DELETE')).status).toBe(204);
      await revoke(again);
      const remaining = await sql`SELECT id FROM mcp_tokens WHERE agent_id = ${first}`;
      for (const { id } of remaining) await revoke(id);
      // With no token left the agent stays, so its mentions still name it.
      const { mentionables } = (await ok(
        await request(`workspaces/${workspaceId}/mentionables`),
      )) as { mentionables: { id: string; connected: boolean }[] };
      expect(mentionables.find(({ id }) => id === first)).toMatchObject({ connected: false });
      await connect('Throw');
      expect(await agentId('Throw')).toBe(first);
    });

    it('replies and mentions through MCP, and reads them back on get_task', async () => {
      const { addCommentTool } = await import('../mcp/write');
      const { getTask } = await import('../mcp/read');
      const { ToolError } = await import('../mcp/read');
      const token = agent();
      const reply = await addCommentTool(
        token,
        mcpTools.add_comment.input.parse({
          task: taskId,
          body: 'Done, @Itai. Handing off to @T3 Code and `@Throw` (not this one).',
          replyToId: commentId,
        }),
      );
      expect(await replyOf(reply.commentId)).toBe(commentId);
      const [stored] = await sql`SELECT body FROM comments WHERE id = ${reply.commentId}`;
      expect(stored!.body[0].content).toEqual([
        text('Done, '),
        mentionLink({ kind: 'person', id: owner.id, name: 'Itai' }),
        text('. Handing off to '),
        await mentionOf('T3 Code'),
        text(' and '),
        { type: 'text', text: '@Throw', styles: { code: true } },
        text(' (not this one).'),
      ]);
      await expect(
        addCommentTool(token, { task: otherTaskId, body: 'Nope', replyToId: commentId }),
      ).rejects.toBeInstanceOf(ToolError);
      await expect(
        addCommentTool(token, { task: taskId, body: 'Nope', replyToId: uuidv7() }),
      ).rejects.toBeInstanceOf(ToolError);

      // A retried reply whose comment was deleted after it was written is a replay.
      const doomed = uuidv7();
      await ok(await comment('Soon gone', undefined, taskId, doomed), 201);
      const operationId = uuidv7();
      const sent = { task: taskId, body: 'Answer', replyToId: doomed, operationId };
      const first = await addCommentTool(token, sent);
      await ok(await request(`comments/${doomed}`, 'DELETE'));
      expect(await addCommentTool(token, sent)).toEqual(first);
      await ok(await request(`comments/${first.commentId}`, 'DELETE'));

      // The owner asks the agent something, picking it from the app's list.
      await ok(
        await comment(
          body(await mentionOf('Throw Orchestrator'), ' please check'),
          reply.commentId,
        ),
        201,
      );
      // People and agents are named as they are now, wherever the mention was written.
      await sql`UPDATE "user" SET name = 'Itai L' WHERE id = ${owner.id}`;
      const read = mcpTools.get_task.output.parse(
        await getTask(token, mcpTools.get_task.input.parse({ task: taskId })),
      );
      await sql`UPDATE "user" SET name = 'Itai' WHERE id = ${owner.id}`;
      const [question, answer, original] = read.comments.items;
      expect(answer).toMatchObject({
        id: reply.commentId,
        body: {
          markdown: 'Done, @Itai L. Handing off to @T3 Code and `@Throw` (not this one).',
          lossy: false,
        },
        replyToId: commentId,
        replyTo: {
          id: commentId,
          userId: owner.id,
          viaTokenName: null,
          excerpt: 'Can you look at the sync?',
        },
        mentions: [
          { kind: 'person', id: owner.id, name: 'Itai L' },
          { kind: 'agent', id: await agentId('T3 Code'), name: 'T3 Code' },
        ],
        mentionsYou: false,
      });
      expect(question).toMatchObject({
        body: { markdown: '@Throw Orchestrator please check', lossy: false },
        replyToId: reply.commentId,
        replyTo: {
          viaTokenName: 'Throw Orchestrator',
          excerpt: 'Done, @Itai L. Handing off to @T3 Code and @Throw (not this one).',
        },
        mentions: [{ kind: 'agent', name: 'Throw Orchestrator' }],
        mentionsYou: true,
      });
      expect(original).toMatchObject({ replyToId: null, replyTo: null, mentions: [] });
      // Another agent is not the one mentioned.
      const other = mcpTools.get_task.output.parse(
        await getTask(agent('T3 Code'), mcpTools.get_task.input.parse({ task: taskId })),
      );
      expect(other.comments.items.map(({ mentionsYou }) => mentionsYou)).toEqual([
        false,
        true,
        false,
      ]);
    });

    it('carries reply and mention details to list_changes and webhooks, never the text', async () => {
      const webhookId = uuidv7();
      await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${webhookId}, ${owner.id}, ${workspaceId}, ${projectId}, 'Receiver', 'https://example.com', 'x', false)`;
      const { listChanges } = await import('../mcp/listChanges');
      const { cursor } = await listChanges(agent(), mcpTools.list_changes.input.parse({}));
      const id = uuidv7();
      const orchestrator = await mentionOf('Throw Orchestrator');
      await ok(
        await comment(body(orchestrator, ' can you take this?'), commentId, taskId, id),
        201,
      );
      await ok(await request(`comments/${id}`, 'DELETE'));

      const payloads = (
        await sql`SELECT payload FROM webhook_deliveries WHERE webhook_id = ${webhookId} ORDER BY id`
      ).map(({ payload }) => payload as Record<string, unknown>);
      const mention = {
        kind: 'agent',
        id: await agentId('Throw Orchestrator'),
        name: 'Throw Orchestrator',
      };
      expect(payloads.map((payload) => payload.comment)).toEqual([
        { id, replyToId: commentId, mentions: [mention] },
        { id },
      ]);
      expect(JSON.stringify(payloads)).not.toContain('can you take this');
      await sql`DELETE FROM webhooks WHERE id = ${webhookId}`;

      const feed = await listChanges(agent(), mcpTools.list_changes.input.parse({ since: cursor }));
      const changes = feed.changes.filter((change) => change.entity.id === id);
      expect(changes.map((change) => [change.kind, change.comment])).toEqual([
        [
          'created',
          {
            // Deleted since, so it no longer replies to anything.
            replyToId: null,
            mentions: [mention],
            mentionsYou: true,
          },
        ],
        ['deleted', undefined],
      ]);
      expect(changes[0]!.changes).toEqual([
        {
          field: 'body',
          before: null,
          after: { markdown: '@Throw Orchestrator can you take this?', lossy: false },
        },
      ]);
    });

    it('takes an agent along when its only token is renamed, and moves a shared one', async () => {
      const rename = async (name: string, to: string) => {
        const response = await request(`mcp-tokens/${tokens.get(name)!}`, 'PATCH', { name: to });
        expect(response.status, await response.text()).toBe(200);
        tokens.set(to, tokens.get(name)!);
      };
      const agentRow = async (id: string) =>
        (await sql`SELECT name FROM agents WHERE id = ${id}`)[0]?.name as string | undefined;

      // Its only token: the agent is renamed with it, and so are its mentions.
      await connect('Builder');
      const builder = await agentId('Builder');
      const id = uuidv7();
      await ok(await comment(body(await mentionOf('Builder'), ' ship it'), null, taskId, id), 201);
      await rename('Builder', 'Shipper');
      expect(await agentId('Shipper')).toBe(builder);
      expect(await agentRow(builder)).toBe('Shipper');
      const { getTask } = await import('../mcp/read');
      const read = mcpTools.get_task.output.parse(
        await getTask(agent('Shipper'), mcpTools.get_task.input.parse({ task: taskId })),
      );
      expect(read.comments.items[0]).toMatchObject({
        id,
        body: { markdown: '@Shipper ship it' },
        mentions: [{ kind: 'agent', id: builder, name: 'Shipper' }],
        mentionsYou: true,
      });

      // One of an agent's tokens: it moves to the new name's agent, and the rest stay.
      const first = await connect('Pair');
      const second = await connect('Pair');
      const pair = await agentId('Pair');
      tokens.set('Pair', first);
      await rename('Pair', 'Pair laptop');
      const moved = await agentId('Pair laptop');
      expect(moved).not.toBe(pair);
      expect(await agentRow(pair)).toBe('Pair');
      expect(await agentRow(moved)).toBe('Pair laptop');
      const [stays] = await sql`SELECT agent_id FROM mcp_tokens WHERE id = ${second}`;
      expect(stays!.agent_id).toBe(pair);

      // A name the owner's other agent already has: the token joins that agent.
      await rename('Shipper', 'Pair');
      expect(await agentId('Pair')).toBe(pair);
      expect(await agentRow(builder)).toBe('Shipper');

      // A shared token renamed over and over keeps finding or making agents of its own ids.
      for (const [from, to] of [
        ['Pair', 'Pair desktop'],
        ['Pair desktop', 'Pair'],
        ['Pair', 'Pair again'],
      ] as const)
        await rename(from, to);
      const again = await agentId('Pair again');
      expect(again).not.toBe(tokens.get('Pair again'));
      expect(await agentRow(again)).toBe('Pair again');
    });
  },
);

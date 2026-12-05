import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, mcpTools, STARTER_STATUSES } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const body = (text: string) => [{ type: 'paragraph', content: [{ type: 'text', text }] }];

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
    const comment = (text: string, replyToId?: string | null, on = taskId, id = uuidv7()) =>
      request('comments', 'POST', {
        id,
        taskId: on,
        body: body(text),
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
      tokenId: uuidv7(),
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
      // Agents are named by the workspace's tokens, whoever holds them.
      for (const name of ['Throw Orchestrator', 'Throw', 'T3 Code'])
        await sql`INSERT INTO mcp_tokens (id, user_id, workspace_id, name)
        VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, ${name})`;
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
          { kind: 'person', name: 'Itai', userId: owner.id },
          { kind: 'agent', name: 'T3 Code', userId: null },
          { kind: 'agent', name: 'Throw', userId: null },
          { kind: 'agent', name: 'Throw Orchestrator', userId: null },
        ],
      });
      await ok(
        await request(`workspaces/${workspaceId}/mentionables`, 'GET', undefined, stranger),
        404,
      );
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
      await expect(
        addCommentTool(token, { task: otherTaskId, body: 'Nope', replyToId: commentId }),
      ).rejects.toBeInstanceOf(ToolError);
      await expect(
        addCommentTool(token, { task: taskId, body: 'Nope', replyToId: uuidv7() }),
      ).rejects.toBeInstanceOf(ToolError);

      // The owner asks the agent something, by its name.
      await ok(await comment('@throw orchestrator please check', reply.commentId), 201);
      const read = mcpTools.get_task.output.parse(
        await getTask(token, mcpTools.get_task.input.parse({ task: taskId })),
      );
      const [question, answer, original] = read.comments.items;
      expect(answer).toMatchObject({
        id: reply.commentId,
        replyToId: commentId,
        replyTo: {
          id: commentId,
          userId: owner.id,
          viaTokenName: null,
          excerpt: 'Can you look at the sync?',
        },
        mentions: [
          { kind: 'person', name: 'Itai' },
          { kind: 'agent', name: 'T3 Code' },
        ],
        mentionsYou: false,
      });
      expect(question).toMatchObject({
        replyToId: reply.commentId,
        replyTo: {
          viaTokenName: 'Throw Orchestrator',
          excerpt: expect.stringMatching(/^Done, @Itai/),
        },
        mentions: [{ kind: 'agent', name: 'Throw Orchestrator' }],
        mentionsYou: true,
      });
      expect(original).toMatchObject({ replyToId: null, replyTo: null, mentions: [] });
    });

    it('carries reply and mention details to list_changes and webhooks, never the text', async () => {
      const webhookId = uuidv7();
      await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${webhookId}, ${owner.id}, ${workspaceId}, ${projectId}, 'Receiver', 'https://example.com', 'x', false)`;
      const { listChanges } = await import('../mcp/listChanges');
      const { cursor } = await listChanges(agent(), mcpTools.list_changes.input.parse({}));
      const id = uuidv7();
      await ok(await comment('@Throw Orchestrator can you take this?', commentId, taskId, id), 201);
      await ok(await request(`comments/${id}`, 'DELETE'));

      const payloads = (
        await sql`SELECT payload FROM webhook_deliveries WHERE webhook_id = ${webhookId} ORDER BY id`
      ).map(({ payload }) => payload as Record<string, unknown>);
      expect(payloads.map((payload) => payload.comment)).toEqual([
        { id, replyToId: commentId, mentions: [{ kind: 'agent', name: 'Throw Orchestrator' }] },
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
            mentions: [{ kind: 'agent', name: 'Throw Orchestrator' }],
            mentionsYou: true,
          },
        ],
        ['deleted', undefined],
      ]);
    });
  },
);

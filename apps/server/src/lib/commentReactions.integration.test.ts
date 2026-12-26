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
describe.skipIf(!testPostgres)('comment reactions against Postgres', { timeout: 30_000 }, () => {
  const database = `throw_reactions_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let owner: { id: string; token: string };
  let stranger: { id: string; token: string };
  let workspaceId: string;
  let projectId: string;
  let taskId: string;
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
    return response.json() as Promise<{ txid: number | null }>;
  }
  async function signUp(name: string) {
    const response = await app.request('http://localhost:3000/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
      },
      body: JSON.stringify({ name, email: `${randomUUID()}@example.com`, password: 'password123' }),
    });
    expect(response.status).toBe(200);
    return {
      ...signupResponse.parse(await response.json()).user,
      token: response.headers.get('set-auth-token')!,
    };
  }
  const react = (emoji: string, id = uuidv7(), on = commentId, as = owner) =>
    request('comment-reactions', 'POST', { id, commentId: on, emoji }, as);
  const rows = () =>
    sql`SELECT id, emoji, user_id, via_token_id, via_token_name FROM comment_reactions
        WHERE comment_id = ${commentId} ORDER BY created_at, id`;
  const agent = () => ({
    userId: owner.id,
    workspaceId,
    viaTokenName: 'Throw Orchestrator',
    tokenId: uuidv7(),
    viaAgentId: uuidv7(),
    agentName: 'Agent',
    access: 'full' as const,
    projectIds: null,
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
    workspaceId = (
      await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}`
    )[0]!.workspace_id;
    projectId = uuidv7();
    const ids = STARTER_STATUSES.map(() => uuidv7());
    await ok(
      await request('projects', 'POST', {
        id: projectId,
        workspaceId,
        key: 'REA',
        name: 'Reactions',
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
  }, 60_000);
  beforeEach(async () => {
    taskId = uuidv7();
    await ok(
      await request('tasks', 'POST', {
        id: taskId,
        projectId,
        title: 'Read me',
        description: null,
        descriptionVersion: null,
        position: 'a0',
        parentId: null,
      }),
      201,
    );
    commentId = uuidv7();
    await ok(
      await request('comments', 'POST', { id: commentId, taskId, body: body('Please look') }),
      201,
    );
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('adds a reaction once per reactor and emoji, and replays safely', async () => {
    const id = uuidv7();
    const { txid } = await ok(await react('👍', id), 201);
    expect(txid).toEqual(expect.any(Number));
    // The outbox resending it, and another device adding the same emoji offline.
    expect(await ok(await react('👍', id))).toEqual({ txid: null, appliedTxid: txid });
    expect(await ok(await react('👍'))).toEqual({ txid: null });
    // The same id cannot be reused for another emoji.
    await ok(await react('🎉', id), 409);
    expect(await rows()).toEqual([
      { id, emoji: '👍', user_id: owner.id, via_token_id: null, via_token_name: null },
    ]);
  });

  it('stores emoji in one form and refuses anything else', async () => {
    await ok(await react('❤'), 201);
    expect(await ok(await react('❤️'))).toEqual({ txid: null });
    expect((await rows()).map(({ emoji }) => emoji)).toEqual(['❤️']);
    for (const emoji of ['hi', '👍👍', '', 'x'.repeat(80)]) await ok(await react(emoji), 400);
  });

  it('removes only the reactor’s own reaction, and a removal replays as nothing', async () => {
    const mine = uuidv7();
    await ok(await react('👀', mine), 201);
    const { addCommentReactionTool } = await import('../mcp/write');
    const { reactionId } = await addCommentReactionTool(agent(), {
      commentId,
      emoji: '👀',
    });
    await ok(await request(`comment-reactions/${reactionId}`, 'DELETE'), 403);
    expect((await ok(await request(`comment-reactions/${mine}`, 'DELETE'))).txid).toEqual(
      expect.any(Number),
    );
    expect(await ok(await request(`comment-reactions/${mine}`, 'DELETE'))).toEqual({ txid: null });
    expect((await rows()).map(({ id }) => id)).toEqual([reactionId]);
  });

  it('keeps reactions to members of the comment’s workspace', async () => {
    await ok(await react('👍', uuidv7(), commentId, stranger), 404);
    const id = uuidv7();
    await ok(await react('👍', id), 201);
    await ok(await request(`comment-reactions/${id}`, 'DELETE', undefined, stranger));
    expect(await rows()).toHaveLength(1);
  });

  it('goes with its comment, and a reaction queued for a deleted comment is dropped', async () => {
    await ok(await react('👍'), 201);
    await ok(await request(`comments/${commentId}`, 'DELETE'));
    expect(await rows()).toEqual([]);
    await ok(await react('🎉'), 404);
  });

  it('lets an agent react apart from its owner, and lists reactions on get_task', async () => {
    const { addCommentReactionTool, removeCommentReactionTool } = await import('../mcp/write');
    const { getTask } = await import('../mcp/read');
    const token = agent();
    await ok(await react('👀'), 201);
    const operationId = uuidv7();
    const input = mcpTools.add_comment_reaction.input.parse({
      operationId,
      commentId,
      emoji: '👀',
    });
    const added = await addCommentReactionTool(token, input);
    expect(added).toMatchObject({ outcome: 'added', emoji: '👀' });
    // A retry of the operation answers as the first call did; asking again is existing.
    expect(await addCommentReactionTool(token, input)).toEqual(added);
    expect(
      await addCommentReactionTool(token, { commentId, emoji: '👀', operationId: undefined }),
    ).toMatchObject({ outcome: 'existing', reactionId: added.reactionId });

    const read = await getTask(
      token,
      mcpTools.get_task.input.parse({ task: `REA-${await numberOf(taskId)}` }),
    );
    expect(read.comments.items[0]!.reactions).toEqual([
      {
        emoji: '👀',
        count: 2,
        reactors: [
          { userId: owner.id, viaTokenName: null, agent: null },
          // The test's agent has no row, so it reads as one since deleted.
          { userId: owner.id, viaTokenName: 'Throw Orchestrator', agent: null },
        ],
        byYou: true,
      },
    ]);
    expect(mcpTools.get_task.output.parse(read).comments.items[0]!.reactions).toHaveLength(1);

    const remove = mcpTools.remove_comment_reaction.input.parse({ commentId, emoji: '👀' });
    expect(await removeCommentReactionTool(token, remove)).toMatchObject({
      outcome: 'removed',
      reactionId: added.reactionId,
    });
    expect(await removeCommentReactionTool(token, remove)).toMatchObject({
      outcome: 'absent',
      reactionId: null,
    });
    expect(await rows()).toHaveLength(1);
  });

  it('queues no webhook deliveries and writes no history', async () => {
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, project_id, name, url, encrypted_secret, ignore_token_writes)
      VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, ${projectId}, 'Receiver', 'https://example.com', 'x', false)`;
    const before = await counts();
    const id = uuidv7();
    await ok(await react('🚀', id), 201);
    const { addCommentReactionTool } = await import('../mcp/write');
    await addCommentReactionTool(agent(), { commentId, emoji: '🚀', operationId: undefined });
    await ok(await request(`comment-reactions/${id}`, 'DELETE'));
    expect(await counts()).toEqual(before);
    await sql`DELETE FROM webhooks WHERE project_id = ${projectId}`;
  });

  async function counts() {
    const [row] = await sql`SELECT
      (SELECT count(*) FROM webhook_deliveries)::int AS deliveries,
      (SELECT count(*) FROM comment_activity)::int AS comments,
      (SELECT count(*) FROM task_activity)::int AS tasks`;
    return row;
  }
  async function numberOf(id: string) {
    const [row] = await sql`SELECT number FROM tasks WHERE id = ${id}`;
    return row!.number as number;
  }
});

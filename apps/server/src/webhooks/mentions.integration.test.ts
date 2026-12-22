import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  createMcpTokenResponseSchema,
  mentionLink,
  STARTER_STATUSES,
  webhookPayloadSchema,
  webhookSecretResponseSchema,
  webhooksResponseSchema,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { uuidv7 } from 'uuidv7';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
const changesSchema = z.object({
  changes: z.array(
    z.object({
      type: z.string(),
      kind: z.string(),
      entity: z.object({ id: z.string(), taskKey: z.string().nullable() }),
      comment: z.object({ mentionsYou: z.boolean(), repliesToYou: z.boolean() }).optional(),
    }),
  ),
  cursor: z.string(),
  hasMore: z.boolean(),
});

type Account = { id: string; token: string };
type Board = { projectId: string; taskId: string };

const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const paragraph = (...content: unknown[]) => [{ type: 'paragraph', content }];

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'webhooks and list_changes for @mentions of an agent (THR-216)',
  { timeout: 30_000 },
  () => {
    const database = `throw_mention_hooks_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: Account;
    let stranger: Account;
    let workspaceId: string;
    let site: Board;
    let docs: Board;
    let claim: typeof import('./worker').claim;
    let boards = 0;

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
    /** A project whose one task sits in its backlog (Ideas) status. */
    async function board(name: string): Promise<Board> {
      const key = `M${String.fromCharCode(65 + boards++)}`;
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
          position: 'a0',
          statuses: STARTER_STATUSES.map((starter, i) => ({
            ...starter,
            id: statuses[i],
            position: `a${i}`,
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
          title: `${name} idea`,
          description: null,
          descriptionVersion: null,
          position: 'a0',
          parentId: null,
        }),
        201,
      );
      await sql`UPDATE tasks SET status_id = ${statuses[0]!} WHERE id = ${taskId}`;
      return { projectId, taskId };
    }
    async function agentWithToken(name: string, as = owner) {
      const made = createMcpTokenResponseSchema.parse(
        await ok(
          await request(
            'mcp-tokens',
            'POST',
            {
              workspaceId: as === owner ? workspaceId : await memberOf(as.id),
              name,
              agent: { name },
            },
            as,
          ),
          201,
        ),
      );
      const agentId = made.agents?.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))?.id;
      return { secret: made.token, agentId: agentId! };
    }
    const memberOf = async (userId: string) =>
      (await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId}`)[0]!
        .workspace_id as string;
    async function call(secret: string, name: string, args: object = {}) {
      const response = await app.request(`${origin}/api/mcp`, {
        method: 'POST',
        headers: {
          Host: 'localhost:3000',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${secret}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
      expect(response.status).toBe(200);
      const { result } = toolResult.parse(await response.json());
      return {
        error: result.isError ? result.content[0]!.text : null,
        data: result.structuredContent ?? {},
      };
    }
    async function createHook(fields: object, status = 201) {
      const body = await ok(
        await request('webhooks', 'POST', {
          workspaceId,
          name: 'Wake',
          url: 'https://example.com/hook',
          ignoreTokenWrites: false,
          ...fields,
        }),
        status,
      );
      return status === 201 ? webhookSecretResponseSchema.parse(body).webhook : null;
    }
    const mention = (agentId: string, name: string) =>
      mentionLink({ kind: 'agent', id: agentId, name });
    async function comment(taskId: string, body: unknown, id = uuidv7(), replyToId?: string) {
      await ok(await request('comments', 'POST', { id, taskId, body, replyToId }), 201);
      return id;
    }
    const reply = (taskId: string, replyToId: string, words = 'Done, see the PR') =>
      comment(taskId, paragraph(text(words)), uuidv7(), replyToId);
    /** A comment the agent behind the token writes, as an MCP client does. */
    async function agentNote(
      secret: string,
      taskId: string,
      body = 'Finished, over to you',
      replyToId?: string,
    ) {
      const { error, data } = await call(secret, 'add_comment', {
        operationId: uuidv7(),
        task: taskId,
        body,
        ...(replyToId ? { replyToId } : {}),
      });
      expect(error).toBeNull();
      return data.commentId as string;
    }
    const deliveries = async (webhookId: string) =>
      (
        await sql<
          {
            event: string;
            status: string;
            payload: unknown;
            coalesce_key: string | null;
            due: number;
          }[]
        >`SELECT event, status, payload, coalesce_key,
          round(extract(epoch FROM next_attempt_at - clock_timestamp()))::int AS due
        FROM webhook_deliveries WHERE webhook_id = ${webhookId} ORDER BY id`
      ).map((row) => ({ ...row, payload: webhookPayloadSchema.parse(row.payload) }));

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
      ({ claim } = await import('./worker'));
      env.REGISTRATION = 'open';
      owner = await signUp('Owner');
      stranger = await signUp('Stranger');
      workspaceId = await memberOf(owner.id);
      site = await board('Site');
      docs = await board('Docs');
    }, 60_000);
    beforeEach(async () => {
      await sql`DELETE FROM webhooks`;
      await sql`DELETE FROM webhook_quiet_modes`;
    });
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    /** Changes a task's priority, as a device does. */
    async function touch(taskId: string) {
      const [task] = await sql`SELECT priority FROM tasks WHERE id = ${taskId}`;
      await ok(
        await request(`tasks/${taskId}`, 'PATCH', {
          changeId: uuidv7(),
          changes: { priority: { before: task!.priority, after: task!.priority === 1 ? 2 : 1 } },
        }),
      );
    }
    /** Renames a task, as a device does. */
    async function rename(taskId: string, title: string) {
      const [task] = await sql`SELECT title FROM tasks WHERE id = ${taskId}`;
      await ok(
        await request(`tasks/${taskId}`, 'PATCH', {
          changeId: uuidv7(),
          changes: { title: { before: task!.title, after: title } },
        }),
      );
    }
    const orchestratorHook = (agentId: string, fields: object = {}) =>
      createHook({
        mentionAgentId: agentId,
        projectId: site.projectId,
        agentTrigger: 'project_and_mentions',
        ...fields,
      });

    it('wakes an orchestrator once for each change in its project and each mention or reply anywhere (THR-252)', async () => {
      const agent = await agentWithToken('Orchestrator');
      const helper = await agentWithToken('Helper');
      const inventory = webhooksResponseSchema.parse(await ok(await request('webhooks')));
      expect(inventory.agentTriggers).toBe(true);
      expect(
        inventory.workspaces
          .find(({ id }) => id === workspaceId)
          ?.agents.find(({ id }) => id === agent.agentId),
      ).toEqual({ id: agent.agentId, name: 'Orchestrator', paused: false, projectIds: null });
      const hook = (await orchestratorHook(agent.agentId))!;
      expect(hook).toMatchObject({
        mentionAgentId: agent.agentId,
        projectId: site.projectId,
        agentTrigger: 'project_and_mentions',
      });
      const ask = paragraph(text('Over to '), mention(agent.agentId, 'Orchestrator'));
      const events = async () =>
        (await deliveries(hook.id)).map(({ event, payload }) => [event, payload.projectKey]);
      const siteKey = 'MA';
      const docsKey = 'MB';

      // A change in its project: one delivery. One in another project: none.
      await touch(site.taskId);
      await touch(docs.taskId);
      expect(await events()).toEqual([['task.updated', siteKey]]);

      // A mention in another project: one delivery. One in its own project: one, not two.
      await comment(docs.taskId, ask);
      const inside = await comment(site.taskId, ask);
      expect(await events()).toEqual([
        ['task.updated', siteKey],
        ['comment.created', docsKey],
        ['comment.created', siteKey],
      ]);
      expect(
        (await deliveries(hook.id)).filter(({ payload }) => payload.comment?.id === inside),
      ).toHaveLength(1);

      // A reply to its comment in another project wakes it; its own comments never do, in its
      // project or out of it. Another agent's comment in its project does.
      const note = await agentNote(agent.secret, docs.taskId);
      await agentNote(agent.secret, site.taskId, 'Working on it');
      expect(await deliveries(hook.id)).toHaveLength(3);
      await reply(docs.taskId, note);
      await agentNote(helper.secret, site.taskId, 'Helping');
      expect((await events()).slice(3)).toEqual([
        ['comment.created', docsKey],
        ['comment.created', siteKey],
      ]);
      // Its own task change in its project is no reason to wake it either.
      const [current] = await sql`SELECT title FROM tasks WHERE id = ${site.taskId}`;
      const own = await call(agent.secret, 'update_task', {
        operationId: uuidv7(),
        task: site.taskId,
        changes: { title: { before: current!.title, after: 'Orchestrated' } },
      });
      expect(own.error).toBeNull();
      expect(await deliveries(hook.id)).toHaveLength(5);
    });

    it("follows its agent's pause and projects, and refuses a project the agent cannot reach (THR-252)", async () => {
      const agent = await agentWithToken('Bounded');
      const hook = (await orchestratorHook(agent.agentId))!;
      const ask = paragraph(text('Ping '), mention(agent.agentId, 'Bounded'));

      // Paused, nothing wakes it: neither its project's changes nor mentions elsewhere.
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { paused: true }));
      await touch(site.taskId);
      await comment(docs.taskId, ask);
      expect(await deliveries(hook.id)).toEqual([]);
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { paused: false }));
      await touch(site.taskId);
      await comment(docs.taskId, ask);
      expect(await deliveries(hook.id)).toHaveLength(2);

      // Limited to Docs, its project is out of reach: what waits from there goes, its changes
      // send nothing, and mentions in Docs still wake it.
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { projectIds: [docs.projectId] }));
      expect((await deliveries(hook.id)).map(({ payload }) => payload.projectId)).toEqual([
        docs.projectId,
      ]);
      await touch(site.taskId);
      await comment(site.taskId, ask);
      expect(await deliveries(hook.id)).toHaveLength(1);
      await comment(docs.taskId, ask);
      expect(await deliveries(hook.id)).toHaveLength(2);

      // The inventory says so, and the server refuses linking it to a project it cannot reach.
      const inventory = webhooksResponseSchema.parse(await ok(await request('webhooks')));
      expect(
        inventory.workspaces
          .find(({ id }) => id === workspaceId)
          ?.agents.find(({ id }) => id === agent.agentId),
      ).toMatchObject({ paused: false, projectIds: [docs.projectId] });
      await ok(
        await request('webhooks', 'POST', {
          workspaceId,
          name: 'Out of reach',
          url: 'https://example.com/hook',
          mentionAgentId: agent.agentId,
          projectId: site.projectId,
        }),
        400,
      );
      const mentionsOnly = (await createHook({ mentionAgentId: agent.agentId }))!;
      await ok(
        await request(`webhooks/${mentionsOnly.id}`, 'PATCH', { projectId: site.projectId }),
        400,
      );
      // A rename leaves the out-of-reach webhook be.
      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { name: 'Renamed' }));
    });

    it('keeps its trigger coherent with its agent and project (THR-252)', async () => {
      const agent = await agentWithToken('Coherent');
      // Without a project, or an agent, there is nothing to combine.
      await createHook(
        { mentionAgentId: agent.agentId, agentTrigger: 'project_and_mentions' },
        400,
      );
      await createHook({ projectId: site.projectId, agentTrigger: 'project_and_mentions' }, 400);
      const hook = (await orchestratorHook(agent.agentId))!;
      await ok(
        await request(`webhooks/${hook.id}`, 'PATCH', {
          projectId: null,
          agentTrigger: 'project_and_mentions',
        }),
        400,
      );
      // An app from before THR-252 sends no trigger: clearing the project leaves the agent's
      // mentions everywhere, and clearing the agent a plain project webhook.
      expect(
        await ok(await request(`webhooks/${hook.id}`, 'PATCH', { projectId: null })),
      ).toMatchObject({ webhook: { projectId: null, agentTrigger: 'mentions' } });
      await ok(
        await request(`webhooks/${hook.id}`, 'PATCH', {
          projectId: site.projectId,
          agentTrigger: 'project_and_mentions',
        }),
      );
      expect(
        await ok(await request(`webhooks/${hook.id}`, 'PATCH', { mentionAgentId: null })),
      ).toMatchObject({
        webhook: { projectId: site.projectId, mentionAgentId: null, agentTrigger: 'mentions' },
      });
    });

    it('folds its project in a quiet window, keeps mentions beside it, and narrows cleanly (THR-252)', async () => {
      const agent = await agentWithToken('Folding');
      const hook = (await orchestratorHook(agent.agentId, { quietWindowSeconds: 60 }))!;
      const ask = paragraph(text('Look, '), mention(agent.agentId, 'Folding'));
      await rename(site.taskId, 'Folded once');
      await touch(site.taskId);
      await comment(docs.taskId, ask);
      const waiting = await deliveries(hook.id);
      // The task's two changes fold into one delivery; the mention waits beside it.
      expect(waiting.map(({ event, coalesce_key, due }) => [event, coalesce_key, due])).toEqual([
        ['task.updated', `task:${site.taskId}`, 60],
        ['comment.created', null, 60],
      ]);
      expect(waiting[0]!.payload.changedFields).toEqual(
        expect.arrayContaining(['title', 'priority']),
      );

      // Typing in its project pushes back what waits, as a change there would.
      await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '5 seconds'
        WHERE webhook_id = ${hook.id}`;
      await ok(await request(`tasks/${site.taskId}/typing`, 'POST'), 204);
      expect((await deliveries(hook.id)).map(({ due }) => due)).toEqual([60, 60]);

      // As mentions in Site alone, neither the task change nor the mention in Docs fits: both go.
      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { agentTrigger: 'mentions' }));
      expect(await deliveries(hook.id)).toEqual([]);
      await ok(
        await request(`webhooks/${hook.id}`, 'PATCH', { agentTrigger: 'project_and_mentions' }),
      );

      // Quiet mode holds everything it follows until it ends, then sends it at once.
      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { quietWindowSeconds: 0 }));
      await ok(await request('webhooks/quiet-mode', 'PUT', { workspaceId, quiet: true }));
      await touch(site.taskId);
      await comment(docs.taskId, ask);
      expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
        'task.updated',
        'comment.created',
      ]);
      expect((await claim()).map(({ webhookId }) => webhookId)).not.toContain(hook.id);
      await ok(await request('webhooks/quiet-mode', 'PUT', { workspaceId, quiet: false }));
      expect((await claim()).filter(({ webhookId }) => webhookId === hook.id)).toHaveLength(2);
    });

    it('follows a merge into another agent within its reach, and goes with a deleted one (THR-252)', async () => {
      const from = await agentWithToken('Before merge');
      const into = await agentWithToken('After merge');
      const hook = (await orchestratorHook(from.agentId, { quietWindowSeconds: 60 }))!;
      await touch(site.taskId);
      await comment(docs.taskId, paragraph(text('Hi '), mention(from.agentId, 'Before merge')));
      expect(await deliveries(hook.id)).toHaveLength(2);

      // The target reaches only Docs: the webhook follows it, keeping its trigger, and drops
      // what waits from Site, which the target cannot read.
      await ok(await request(`agents/${into.agentId}`, 'PATCH', { projectIds: [docs.projectId] }));
      await ok(await request(`agents/${from.agentId}/merge`, 'POST', { intoId: into.agentId }));
      const [row] =
        await sql`SELECT mention_agent_id, agent_trigger FROM webhooks WHERE id = ${hook.id}`;
      expect(row).toEqual({
        mention_agent_id: into.agentId,
        agent_trigger: 'project_and_mentions',
      });
      expect((await deliveries(hook.id)).map(({ payload }) => payload.projectId)).toEqual([
        docs.projectId,
      ]);
      await comment(docs.taskId, paragraph(mention(into.agentId, 'After merge')));
      expect(await deliveries(hook.id)).toHaveLength(2);

      const [spare] = await sql`INSERT INTO agents (id, user_id, workspace_id, name)
        VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, 'Spare orchestrator') RETURNING id`;
      const doomed = (await orchestratorHook(spare!.id))!;
      await ok(await request(`agents/${spare!.id}`, 'DELETE'), 204);
      expect(await sql`SELECT id FROM webhooks WHERE id = ${doomed.id}`).toHaveLength(0);
    });

    it("binds a webhook to one of the owner's own agents, listed for the picker", async () => {
      const { agentId } = await agentWithToken('Reviewer');
      const theirs = await agentWithToken('Theirs', stranger);
      const inventory = webhooksResponseSchema.parse(await ok(await request('webhooks')));
      expect(inventory.mentionTargets).toBe(true);
      expect(inventory.workspaces.find(({ id }) => id === workspaceId)?.agents).toContainEqual({
        id: agentId,
        name: 'Reviewer',
        paused: false,
        projectIds: null,
      });
      const hook = await createHook({ mentionAgentId: agentId });
      expect(hook?.mentionAgentId).toBe(agentId);
      // Another person's agent, in another workspace, is refused, on create and update.
      await createHook({ mentionAgentId: theirs.agentId }, 400);
      await ok(
        await request(`webhooks/${hook!.id}`, 'PATCH', { mentionAgentId: theirs.agentId }),
        400,
      );
      const cleared = await ok(
        await request(`webhooks/${hook!.id}`, 'PATCH', { mentionAgentId: null }),
      );
      expect(cleared).toMatchObject({ webhook: { mentionAgentId: null } });
    });

    it('wakes on comments that newly mention its agent, on a backlog task, and nothing else', async () => {
      const { agentId } = await agentWithToken('Triage');
      const other = await agentWithToken('Bystander');
      const hook = (await createHook({ mentionAgentId: agentId }))!;
      const everything = (await createHook({}))!;

      // Neither a task change nor a comment for someone else wakes it.
      const [task] = await sql`SELECT priority FROM tasks WHERE id = ${site.taskId}`;
      await ok(
        await request(`tasks/${site.taskId}`, 'PATCH', {
          changeId: uuidv7(),
          changes: { priority: { before: task!.priority, after: task!.priority === 1 ? 2 : 1 } },
        }),
      );
      await comment(site.taskId, paragraph(text('Plain note')));
      await comment(site.taskId, paragraph(text('Ask '), mention(other.agentId, 'Bystander')));
      expect(await deliveries(hook.id)).toEqual([]);
      expect((await deliveries(everything.id)).length).toBeGreaterThanOrEqual(2);

      const asked = await comment(
        site.taskId,
        paragraph(text('Please look, '), mention(agentId, 'Triage')),
      );
      const [delivery, ...rest] = await deliveries(hook.id);
      expect(rest).toEqual([]);
      expect(delivery).toMatchObject({ event: 'comment.created', status: 'pending' });
      // The payload is the comment notice every subscriber already reads.
      expect(delivery!.payload).toMatchObject({
        event: 'comment.created',
        entityType: 'comment',
        taskId: site.taskId,
        comment: { id: asked, mentions: [{ kind: 'agent', id: agentId, name: 'Triage' }] },
      });

      // A typo fix that keeps the mention does not wake it again; adding it to another does.
      await ok(
        await request(`comments/${asked}`, 'PATCH', {
          body: paragraph(text('Please look again, '), mention(agentId, 'Triage')),
        }),
      );
      const plain = await comment(site.taskId, paragraph(text('Later')));
      await ok(
        await request(`comments/${plain}`, 'PATCH', {
          body: paragraph(text('Later, '), mention(agentId, 'Triage')),
        }),
      );
      expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
        'comment.created',
        'comment.updated',
      ]);
      // Deleting a comment that mentions it sends nothing.
      await ok(await request(`comments/${asked}`, 'DELETE'));
      expect(await deliveries(hook.id)).toHaveLength(2);
    });

    it("keeps to the webhook's project and the agent's, and stays quiet for its own or while paused", async () => {
      const agent = await agentWithToken('Scoped');
      const scoped = (await createHook({ mentionAgentId: agent.agentId }))!;
      const siteOnly = (await createHook({
        mentionAgentId: agent.agentId,
        projectId: site.projectId,
      }))!;
      const ask = paragraph(text('Hey '), mention(agent.agentId, 'Scoped'));

      await comment(docs.taskId, ask);
      expect(await deliveries(scoped.id)).toHaveLength(1);
      expect(await deliveries(siteOnly.id)).toEqual([]);

      // Limited to Site, the agent could not read Docs, so a mention there wakes nothing, and
      // the one still waiting from there is dropped (THR-252).
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { projectIds: [site.projectId] }));
      expect(await deliveries(scoped.id)).toEqual([]);
      await comment(docs.taskId, ask);
      expect(await deliveries(scoped.id)).toEqual([]);
      await comment(site.taskId, ask);
      expect(await deliveries(scoped.id)).toHaveLength(1);
      expect(await deliveries(siteOnly.id)).toHaveLength(1);

      // Its own comment mentioning itself is no reason to wake it.
      const own = await call(agent.secret, 'add_comment', {
        operationId: uuidv7(),
        task: site.taskId,
        body: 'Note to self, @Scoped',
      });
      expect(own.error).toBeNull();
      const [linked] =
        await sql`SELECT body::text LIKE ${`%throw-mention:agent:${agent.agentId}%`} AS linked
        FROM comments WHERE via_agent_id = ${agent.agentId}`;
      expect(linked!.linked).toBe(true);
      expect(await deliveries(scoped.id)).toHaveLength(1);

      // Paused, its tokens are refused, so it is not woken; what waits stays for its resuming.
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { paused: true }));
      await comment(site.taskId, ask);
      expect(await deliveries(scoped.id)).toHaveLength(1);
    });

    it('waits out a quiet window, pushed back by each mention, and holds in quiet mode', async () => {
      const { agentId } = await agentWithToken('Patient');
      const hook = (await createHook({ mentionAgentId: agentId, quietWindowSeconds: 60 }))!;
      const ask = paragraph(text('Ping '), mention(agentId, 'Patient'));
      await comment(site.taskId, ask);
      await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '5 seconds'
        WHERE webhook_id = ${hook.id}`;
      // A change it does not follow leaves the wait alone.
      await comment(site.taskId, paragraph(text('Unrelated')));
      expect((await deliveries(hook.id)).map(({ due }) => due)).toEqual([5]);
      await comment(docs.taskId, ask);
      const waiting = await deliveries(hook.id);
      // Comments are never folded: each mention is its own delivery, and both wait the window.
      expect(waiting.map(({ due, coalesce_key }) => [due, coalesce_key])).toEqual([
        [60, null],
        [60, null],
      ]);

      await sql`DELETE FROM webhook_deliveries WHERE webhook_id = ${hook.id}`;
      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { quietWindowSeconds: 0 }));
      await ok(await request('webhooks/quiet-mode', 'PUT', { workspaceId, quiet: true }));
      await comment(site.taskId, ask);
      expect(await deliveries(hook.id)).toHaveLength(1);
      expect((await claim()).map(({ webhookId }) => webhookId)).not.toContain(hook.id);
      await ok(await request('webhooks/quiet-mode', 'PUT', { workspaceId, quiet: false }));
      expect((await claim()).map(({ webhookId }) => webhookId)).toContain(hook.id);
    });

    it('drops what waits that a narrowed webhook no longer follows, and keeps it when widened', async () => {
      const { agentId } = await agentWithToken('Narrow');
      const hook = (await createHook({ quietWindowSeconds: 60 }))!;
      const asked = await comment(site.taskId, paragraph(text('Hi '), mention(agentId, 'Narrow')));
      const plain = await comment(site.taskId, paragraph(text('Plain')));
      await comment(docs.taskId, paragraph(text('Also '), mention(agentId, 'Narrow')));
      // A retry already under way is not this change's to drop.
      await sql`INSERT INTO webhook_deliveries (id, webhook_id, event, payload, attempts)
        SELECT ${uuidv7()}, webhook_id, event, payload, 1 FROM webhook_deliveries
        WHERE webhook_id = ${hook.id} AND payload -> 'comment' ->> 'id' = ${plain}`;
      expect(await deliveries(hook.id)).toHaveLength(4);

      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { mentionAgentId: agentId }));
      let left = await deliveries(hook.id);
      expect(left).toHaveLength(3);
      expect(left.filter(({ payload }) => payload.comment?.id === asked)).toHaveLength(1);

      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { projectId: site.projectId }));
      left = await deliveries(hook.id);
      expect(left.map(({ payload }) => payload.comment?.id)).toEqual([asked, plain]);

      // Widening again brings nothing back and drops nothing.
      await ok(
        await request(`webhooks/${hook.id}`, 'PATCH', { mentionAgentId: null, projectId: null }),
      );
      expect(await deliveries(hook.id)).toHaveLength(2);
    });

    it('follows a merge into another agent, and goes with a deleted one', async () => {
      const from = await agentWithToken('Old name');
      const into = await agentWithToken('New name');
      const hook = (await createHook({ mentionAgentId: from.agentId }))!;
      await ok(await request(`agents/${from.agentId}/merge`, 'POST', { intoId: into.agentId }));
      const [row] = await sql`SELECT mention_agent_id FROM webhooks WHERE id = ${hook.id}`;
      expect(row!.mention_agent_id).toBe(into.agentId);
      await comment(site.taskId, paragraph(mention(into.agentId, 'New name')));
      expect(await deliveries(hook.id)).toHaveLength(1);

      const [spare] = await sql`INSERT INTO agents (id, user_id, workspace_id, name)
        VALUES (${uuidv7()}, ${owner.id}, ${workspaceId}, 'Spare') RETURNING id`;
      const doomed = (await createHook({ mentionAgentId: spare!.id }))!;
      await ok(await request(`agents/${spare!.id}`, 'DELETE'), 204);
      const left = await sql`SELECT id FROM webhooks WHERE id = ${doomed.id}`;
      expect(left).toHaveLength(0);
    });

    it("wakes on a new reply to its agent's comment, without a mention, and nothing else (THR-251)", async () => {
      const agent = await agentWithToken('Answered');
      const other = await agentWithToken('Elsewhere');
      const hook = (await createHook({ mentionAgentId: agent.agentId }))!;
      const note = await agentNote(agent.secret, site.taskId);
      const theirs = await agentNote(other.secret, site.taskId);
      const plain = await comment(site.taskId, paragraph(text('My own note')));
      // The agent's own comment is no mention of it.
      expect(await deliveries(hook.id)).toEqual([]);

      const answer = await reply(site.taskId, note);
      const [delivery, ...rest] = await deliveries(hook.id);
      expect(rest).toEqual([]);
      expect(delivery).toMatchObject({ event: 'comment.created', status: 'pending' });
      expect(delivery!.payload.comment).toEqual({
        id: answer,
        replyToId: note,
        replyToAgentId: agent.agentId,
        mentions: [],
      });

      // Replies to another agent's comment or a person's, and the agent's own reply to itself,
      // wake nothing.
      await reply(site.taskId, theirs);
      await reply(site.taskId, plain);
      await agentNote(agent.secret, site.taskId, 'And one more thing', note);
      expect(await deliveries(hook.id)).toHaveLength(1);

      // Editing or deleting the reply does not wake it again.
      await ok(
        await request(`comments/${answer}`, 'PATCH', { body: paragraph(text('Done, see PR')) }),
      );
      await ok(await request(`comments/${answer}`, 'DELETE'));
      expect(await deliveries(hook.id)).toHaveLength(1);

      // Out of the agent's projects, or paused, a reply wakes nothing. Narrowing also drops the
      // reply still waiting from the project it left (THR-252).
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { projectIds: [docs.projectId] }));
      expect(await deliveries(hook.id)).toEqual([]);
      await reply(site.taskId, note);
      expect(await deliveries(hook.id)).toEqual([]);
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { projectIds: null }));
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { paused: true }));
      await reply(site.taskId, note);
      expect(await deliveries(hook.id)).toEqual([]);
      await ok(await request(`agents/${agent.agentId}`, 'PATCH', { paused: false }));
      await reply(site.taskId, note);
      expect(await deliveries(hook.id)).toHaveLength(1);
    });

    it('waits out a quiet window with replies, and keeps a waiting reply when narrowed', async () => {
      const agent = await agentWithToken('Waiting');
      const note = await agentNote(agent.secret, site.taskId);
      const quiet = (await createHook({ mentionAgentId: agent.agentId, quietWindowSeconds: 60 }))!;
      await reply(site.taskId, note);
      await sql`UPDATE webhook_deliveries SET next_attempt_at = clock_timestamp() + interval '5 seconds'
        WHERE webhook_id = ${quiet.id}`;
      // A comment it does not follow leaves the wait alone; another reply pushes it back.
      await comment(site.taskId, paragraph(text('Unrelated')));
      expect((await deliveries(quiet.id)).map(({ due }) => due)).toEqual([5]);
      await reply(site.taskId, note, 'Also this');
      expect(
        (await deliveries(quiet.id)).map(({ due, coalesce_key }) => [due, coalesce_key]),
      ).toEqual([
        [60, null],
        [60, null],
      ]);

      // A webhook for every change narrowed to the agent keeps the waiting reply, not its edit.
      const hook = (await createHook({ quietWindowSeconds: 60 }))!;
      const answer = await reply(site.taskId, note);
      await ok(await request(`comments/${answer}`, 'PATCH', { body: paragraph(text('Edited')) }));
      await comment(site.taskId, paragraph(text('Plain')));
      expect((await deliveries(hook.id)).map(({ event }) => event)).toEqual([
        'comment.created',
        'comment.updated',
        'comment.created',
      ]);
      await ok(await request(`webhooks/${hook.id}`, 'PATCH', { mentionAgentId: agent.agentId }));
      const left = await deliveries(hook.id);
      expect(left.map(({ event, payload }) => [event, payload.comment?.id])).toEqual([
        ['comment.created', answer],
      ]);
      // The kept reply's notice says whom it answers.
      expect(left[0]!.payload.comment?.replyToAgentId).toBe(agent.agentId);
    });

    it("lists new replies to the agent's comments with mentionedOnly, not its own or others'", async () => {
      const reader = await agentWithToken('Replied');
      const other = await agentWithToken('Neighbour');
      const read = async (args: object) => {
        const { error, data } = await call(reader.secret, 'list_changes', args);
        expect(error).toBeNull();
        return changesSchema.parse(data);
      };
      const note = await agentNote(reader.secret, site.taskId);
      const theirs = await agentNote(other.secret, site.taskId);
      const start = (await read({})).cursor;

      const answer = await reply(site.taskId, note);
      await reply(site.taskId, theirs);
      await agentNote(reader.secret, site.taskId, 'Following up myself', note);
      await ok(
        await request(`comments/${answer}`, 'PATCH', { body: paragraph(text('Edited answer')) }),
      );
      // Its own reply to itself is no reply to it, even when it reads its own writes.
      for (const includeOwn of [false, true]) {
        const page = await read({ since: start, mentionedOnly: true, includeOwn });
        expect(page.changes.map(({ kind, entity }) => [kind, entity.id])).toEqual([
          ['created', answer],
        ]);
        expect(page.changes[0]!.comment).toEqual({ mentionsYou: false, repliesToYou: true });
      }
      // The whole feed marks it too, and the edit, which reads as a reply to it but is not listed
      // with mentionedOnly.
      const all = await read({ since: start, includeOwn: true });
      expect(
        all.changes
          .filter(({ comment }) => comment?.repliesToYou)
          .map(({ kind, entity }) => [kind, entity.id]),
      ).toEqual([
        ['created', answer],
        ['updated', answer],
      ]);

      // get_task marks it as well.
      const task = await call(reader.secret, 'get_task', { task: site.taskId });
      const items = (task.data.comments as { items: { id: string; repliesToYou: boolean }[] })
        .items;
      expect(items.filter(({ repliesToYou }) => repliesToYou).map(({ id }) => id)).toEqual([
        answer,
      ]);

      // Once the agent's comment is deleted the reply stands alone, as the app shows it.
      await ok(await request(`comments/${note}`, 'DELETE'));
      expect((await read({ since: start, mentionedOnly: true })).changes).toEqual([]);
    });

    it('lists only changes mentioning the agent, in its projects, and keeps the cursor moving', async () => {
      const reader = await agentWithToken('Reader');
      const read = async (args: object) => {
        const { error, data } = await call(reader.secret, 'list_changes', args);
        expect(error).toBeNull();
        return changesSchema.parse(data);
      };
      const start = (await read({})).cursor;
      const ask = (taskId: string) =>
        comment(taskId, paragraph(text('Over to '), mention(reader.agentId, 'Reader')));
      const first = await ask(site.taskId);
      await comment(site.taskId, paragraph(text('Not for you')));
      const [task] = await sql`SELECT title FROM tasks WHERE id = ${site.taskId}`;
      await ok(
        await request(`tasks/${site.taskId}`, 'PATCH', {
          changeId: uuidv7(),
          changes: { title: { before: task!.title, after: `${task!.title}, renamed` } },
        }),
      );
      const second = await ask(docs.taskId);
      // Mentioned only as text, without a link, it is no mention.
      await comment(site.taskId, paragraph(text(`throw-mention:agent:${reader.agentId}`)));

      // Paged one at a time, only the two mentions come back, and the cursor ends past it all.
      const page = await read({ since: start, mentionedOnly: true, limit: 1 });
      expect(page.changes.map(({ entity }) => entity.id)).toEqual([first]);
      expect(page.changes[0]!.comment?.mentionsYou).toBe(true);
      expect(page.hasMore).toBe(true);
      // A page cursor is read with the same settings it was made with.
      expect((await call(reader.secret, 'list_changes', { since: page.cursor })).error).toMatch(
        /cursor/i,
      );
      const rest = await read({ since: page.cursor, mentionedOnly: true, limit: 1 });
      expect(rest.changes.map(({ entity }) => entity.id)).toEqual([second]);
      let cursor = rest.cursor;
      if (rest.hasMore) {
        const end = await read({ since: cursor, mentionedOnly: true, limit: 1 });
        expect(end.changes).toEqual([]);
        expect(end.hasMore).toBe(false);
        cursor = end.cursor;
      }
      // Nothing new: nothing again, rather than the same mentions.
      expect((await read({ since: cursor, mentionedOnly: true })).changes).toEqual([]);
      // Unfiltered from the same cursor, the changes passed meanwhile are not read again.
      expect((await read({ since: cursor })).changes).toEqual([]);

      // Limited to Site, a mention in Docs is not its to read.
      await ok(
        await request(`agents/${reader.agentId}`, 'PATCH', { projectIds: [site.projectId] }),
      );
      const docsAsk = await ask(docs.taskId);
      const siteAsk = await ask(site.taskId);
      const later = await read({ since: cursor, mentionedOnly: true });
      expect(later.changes.map(({ entity }) => entity.id)).toEqual([siteAsk]);
      expect(later.changes.map(({ entity }) => entity.id)).not.toContain(docsAsk);
    });
  },
);

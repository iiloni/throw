import { randomUUID } from 'node:crypto';
import {
  type Agent,
  API_PROTOCOL_HEADER,
  agentSchema,
  agentsResponseSchema,
  createMcpTokenResponseSchema,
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
const paragraph = (value: string) => [
  { type: 'paragraph', content: [{ type: 'text', text: value, styles: {} }] },
];
const toolResult = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
  }),
});

type Board = { projectId: string; statuses: string[]; taskId: string; key: string };

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'agent access tiers and project scopes (THR-215)',
  { timeout: 30_000 },
  () => {
    const database = `throw_agent_access_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: { id: string; token: string };
    let stranger: { id: string; token: string };
    let workspaceId: string;
    let site: Board;
    let docs: Board;
    let otherWorkspaceProject: string;
    let relationId: string;
    let docsCommentId: string;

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
    async function board(key: string, name: string, inWorkspace = workspaceId, as = owner) {
      const projectId = uuidv7();
      const statuses = STARTER_STATUSES.map(() => uuidv7());
      await ok(
        await request(
          'projects',
          'POST',
          {
            id: projectId,
            workspaceId: inWorkspace,
            key,
            name,
            color: 'teal',
            icon: null,
            position: 'a0',
            statuses: STARTER_STATUSES.map((starter, i) => ({
              ...starter,
              id: statuses[i],
              position: 'a0',
              isDefault: true,
            })),
          },
          as,
        ),
        201,
      );
      const taskId = uuidv7();
      await ok(
        await request(
          'tasks',
          'POST',
          {
            id: taskId,
            projectId,
            title: `${name} work`,
            description: null,
            descriptionVersion: null,
            position: 'a0',
            parentId: null,
          },
          as,
        ),
        201,
      );
      return { projectId, statuses, taskId, key: `${key}-1` };
    }
    async function agentWithToken(name: string) {
      const made = createMcpTokenResponseSchema.parse(
        await ok(await request('mcp-tokens', 'POST', { workspaceId, name, agent: { name } }), 201),
      );
      const agentId = made.agents?.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))?.id;
      return { secret: made.token, agentId: agentId! };
    }
    const setAccess = async (agentId: string, fields: object, status = 200) =>
      ok(await request(`agents/${agentId}`, 'PATCH', fields), status);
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
    const instructions = async (secret: string) => {
      const response = await mcp(secret, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'Test agent', version: '1.0.0' },
      });
      return z
        .object({ result: z.object({ instructions: z.string() }) })
        .parse(await response.json()).result.instructions;
    };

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
      const memberOf = async (userId: string) =>
        (await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${userId}`)[0]!
          .workspace_id as string;
      workspaceId = await memberOf(owner.id);
      site = await board('SITE', 'Site');
      docs = await board('DOC', 'Docs');
      otherWorkspaceProject = (
        await board('ELSE', 'Elsewhere', await memberOf(stranger.id), stranger)
      ).projectId;
      relationId = uuidv7();
      await ok(
        await request('task-relations', 'POST', {
          id: relationId,
          sourceTaskId: docs.taskId,
          targetTaskId: site.taskId,
          kind: 'blocks',
        }),
        201,
      );
      docsCommentId = uuidv7();
      await ok(
        await request('comments', 'POST', {
          id: docsCommentId,
          taskId: docs.taskId,
          body: paragraph('Docs note'),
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

    it('gives an agent full access to every project unless set otherwise', async () => {
      const { secret, agentId } = await agentWithToken('Builder');
      const agents = agentsResponseSchema.parse(
        await ok(await request(`agents?workspaceId=${workspaceId}`)),
      ).agents;
      expect(agents.find(({ id }) => id === agentId)).toMatchObject({
        access: 'full',
        projectIds: null,
      });
      const { data } = await call(secret, 'list_projects', {});
      expect(data.items.map(({ key }: { key: string }) => key).sort()).toEqual(['DOC', 'SITE']);
      expect(await instructions(secret)).not.toContain('Access for the agent');
      const status = await call(secret, 'create_status', {
        operationId: uuidv7(),
        projectId: docs.projectId,
        name: 'Waiting',
        category: 'active',
        color: null,
      });
      expect(status.error).toBeNull();
    });

    it('sets an agent’s tier and projects in its workspace only, for its owner', async () => {
      const { agentId } = await agentWithToken('Scoped');
      const saved = agentSchema.parse(
        await setAccess(agentId, {
          access: 'contributor',
          projectIds: [site.projectId, site.projectId.toUpperCase()],
        }),
      );
      expect(saved).toMatchObject({ access: 'contributor', projectIds: [site.projectId] });
      // A project of another workspace is refused, and nothing changes.
      await setAccess(
        agentId,
        { access: 'read_comment', projectIds: [site.projectId, otherWorkspaceProject] },
        400,
      );
      await setAccess(agentId, { projectIds: [uuidv7()] }, 400);
      await setAccess(agentId, { access: 'admin' }, 400);
      const [after] = agentsResponseSchema
        .parse(await ok(await request(`agents?workspaceId=${workspaceId}`)))
        .agents.filter(({ id }) => id === agentId) as [Agent];
      expect(after).toMatchObject({ access: 'contributor', projectIds: [site.projectId] });
      // Another person cannot change it, even to projects of their own.
      const theirs = otherWorkspaceProject;
      await ok(
        await request(
          `agents/${agentId}`,
          'PATCH',
          { access: 'full', projectIds: [theirs] },
          stranger,
        ),
        404,
      );
      const [unchanged] = await sql`
        SELECT access, project_scope FROM agents WHERE id = ${agentId}`;
      expect(unchanged).toEqual({ access: 'contributor', project_scope: 'selected' });
      expect(
        await sql`SELECT project_id FROM agent_project_scopes WHERE agent_id = ${agentId}`,
      ).toEqual([{ project_id: site.projectId }]);
      // An empty allowlist reaches nothing; null reaches every project again.
      expect(agentSchema.parse(await setAccess(agentId, { projectIds: [] })).projectIds).toEqual(
        [],
      );
      expect(
        agentSchema.parse(await setAccess(agentId, { projectIds: null })).projectIds,
      ).toBeNull();
    });

    it('lists tags with the names of all their parents, whatever is in them', async () => {
      const { secret } = await agentWithToken('Tag reader');
      const names = ['Area, {or} "so"', 'back\\slash', 'NULL'];
      const ids = names.map(() => uuidv7());
      for (const [index, name] of names.entries())
        await sql`
          INSERT INTO tags (id, workspace_id, project_id, parent_id, name)
          VALUES (${ids[index]!}, ${workspaceId}, ${site.projectId}, ${ids[index - 1] ?? null},
            ${name})`;
      const listed = await call(secret, 'list_tags', { projectId: site.projectId });
      const paths = new Map(
        listed.data.items.map(({ id, path }: { id: string; path: string[] }) => [id, path]),
      );
      expect(ids.map((id) => paths.get(id))).toEqual([names.slice(0, 1), names.slice(0, 2), names]);
      await sql`DELETE FROM tags WHERE id = ${ids[0]!}`;
    });

    it('shows a scoped agent only its projects, and says so on connecting', async () => {
      const { secret, agentId } = await agentWithToken('Site reader');
      await setAccess(agentId, { access: 'read_comment', projectIds: [site.projectId] });

      const projects = await call(secret, 'list_projects', {});
      expect(projects.data.items.map(({ key }: { key: string }) => key)).toEqual(['SITE']);
      const tasks = await call(secret, 'list_tasks', {});
      expect(tasks.data.items.map(({ key }: { key: string }) => key)).toEqual([site.key]);
      expect((await call(secret, 'list_tasks', { query: 'Docs' })).data.items).toEqual([]);

      const hidden = await call(secret, 'get_task', { task: docs.key });
      expect(hidden.error).toContain('Task not found in the projects the agent “Site reader”');
      expect((await call(secret, 'get_task', { task: docs.taskId })).error).toContain('not found');
      for (const name of ['list_statuses', 'list_tags', 'list_github_releases'])
        expect((await call(secret, name, { projectId: docs.projectId })).error).toContain(
          'Project not found',
        );
      expect((await call(secret, 'list_statuses', { projectId: site.projectId })).error).toBeNull();

      // Its task's relation to a task it cannot see is hidden, though it still counts as
      // blocked, as the app's blocked mark does.
      const seen = await call(secret, 'get_task', { task: site.key });
      expect(seen.error).toBeNull();
      expect(seen.data.relations).toEqual([]);
      expect(seen.data.task.blocked).toBe(true);

      const told = await instructions(secret);
      expect(told).toContain('Access for the agent “Site reader”: Read & comment');
      expect(told).toContain('only these projects: SITE (Site)');
      expect(told).not.toContain('DOC (Docs)');
    });

    it('lets read & comment comment and react, within its projects only', async () => {
      const { secret, agentId } = await agentWithToken('Commenter');
      await setAccess(agentId, { access: 'read_comment', projectIds: [site.projectId] });

      const comment = await call(secret, 'add_comment', { task: site.key, body: 'Looks good.' });
      expect(comment.error).toBeNull();
      expect(
        (
          await call(secret, 'add_comment_reaction', {
            commentId: comment.data.commentId,
            emoji: '👀',
          })
        ).error,
      ).toBeNull();
      expect((await call(secret, 'add_comment', { task: docs.key, body: 'Hi' })).error).toContain(
        'Task not found',
      );
      expect(
        (await call(secret, 'add_comment_reaction', { commentId: docsCommentId, emoji: '👀' }))
          .error,
      ).toContain('Comment not found');
      expect(
        (await call(secret, 'remove_comment_reaction', { commentId: docsCommentId, emoji: '👀' }))
          .error,
      ).toContain('Comment not found');

      const refused = await call(secret, 'create_task', {
        projectId: site.projectId,
        title: 'Not mine to make',
      });
      expect(refused.error).toContain('has Read & comment access, so it cannot use create_task');
      for (const [name, args] of [
        [
          'update_task',
          { task: site.key, changes: { title: { before: 'Site work', after: 'Renamed' } } },
        ],
        ['add_task_relation', { task: site.key, relation: 'relates_to', other: site.key }],
        ['link_github', { task: site.key, url: 'https://github.com/o/r/pull/1' }],
      ] as const)
        expect((await call(secret, name, args)).error, name).toContain('needs Contributor access');
      const [row] = await sql`SELECT title FROM tasks WHERE id = ${site.taskId}`;
      expect(row!.title).toBe('Site work');
    });

    it('lets a contributor write tasks in its projects, and not across them', async () => {
      const { secret, agentId } = await agentWithToken('Contributor');
      await setAccess(agentId, { access: 'contributor', projectIds: [site.projectId] });

      const made = await call(secret, 'create_task', {
        projectId: site.projectId,
        title: 'Contributed',
      });
      expect(made.error).toBeNull();
      expect(
        (await call(secret, 'create_task', { projectId: docs.projectId, title: 'Elsewhere' }))
          .error,
      ).toContain('Project not found');
      expect(
        (
          await call(secret, 'create_task', {
            projectId: site.projectId,
            title: 'Under a hidden parent',
            parent: docs.key,
          })
        ).error,
      ).toContain('Task not found');

      // Relations need both ends in its projects, to add or remove.
      expect(
        (
          await call(secret, 'add_task_relation', {
            task: made.data.task.key,
            relation: 'blocked_by',
            other: docs.key,
          })
        ).error,
      ).toContain('Task not found');
      expect(
        (
          await call(secret, 'add_task_relation', {
            task: made.data.task.key,
            relation: 'relates_to',
            other: site.key,
          })
        ).error,
      ).toBeNull();
      expect((await call(secret, 'remove_task_relation', { relationId })).error).toContain(
        'Relation not found',
      );
      expect(
        (
          await call(secret, 'remove_task_relation', {
            task: site.key,
            relation: 'blocked_by',
            other: docs.key,
          })
        ).error,
      ).toContain('Task not found');
      const [kept] = await sql`SELECT id FROM task_relations WHERE id = ${relationId}`;
      expect(kept).toBeDefined();

      for (const [name, args] of [
        [
          'create_status',
          {
            operationId: uuidv7(),
            projectId: site.projectId,
            name: 'Nope',
            category: 'active',
            color: null,
          },
        ],
        [
          'create_tag',
          {
            operationId: uuidv7(),
            projectId: site.projectId,
            name: 'Nope',
            parentId: null,
            color: null,
            icon: null,
          },
        ],
      ] as const)
        expect((await call(secret, name, args)).error, name).toContain('needs Full access');
    });

    it('lets full access manage only its projects, and not the whole rail', async () => {
      const { secret, agentId } = await agentWithToken('Site lead');
      await setAccess(agentId, { access: 'full', projectIds: [site.projectId] });
      const status = (projectId: string) =>
        call(secret, 'create_status', {
          operationId: uuidv7(),
          projectId,
          name: 'Blocked',
          category: 'active',
          color: null,
        });
      expect((await status(site.projectId)).error).toBeNull();
      expect((await status(docs.projectId)).error).toContain('Project not found');
      const [docsStatus] =
        await sql`SELECT id FROM statuses WHERE project_id = ${docs.projectId} LIMIT 1`;
      expect(
        (
          await call(secret, 'update_status', {
            operationId: uuidv7(),
            statusId: docsStatus!.id,
            changes: { name: { before: 'x', after: 'y' } },
          })
        ).error,
      ).toContain('Status not found');
      expect(
        (
          await call(secret, 'update_project', {
            operationId: uuidv7(),
            projectId: docs.projectId,
            changes: { name: { before: 'Docs', after: 'Mine now' } },
          })
        ).error,
      ).toContain('Project not found');
      for (const [name, args] of [
        ['create_project', { operationId: uuidv7(), name: 'New' }],
        [
          'move_project',
          {
            operationId: uuidv7(),
            projectId: site.projectId,
            before: { position: 'a0' },
            placement: { side: 'after', neighborId: docs.projectId },
          },
        ],
      ] as const)
        expect((await call(secret, name, args)).error, name).toContain('needs every project');
      expect(
        (await sql`SELECT count(*)::int AS n FROM projects WHERE workspace_id = ${workspaceId}`)[0]!
          .n,
      ).toBe(2);
    });

    it('follows changes in its projects only', async () => {
      const { secret, agentId } = await agentWithToken('Follower');
      await setAccess(agentId, { access: 'read_comment', projectIds: [site.projectId] });
      const start = await call(secret, 'list_changes', {});
      for (const [taskId, text] of [
        [docs.taskId, 'Hidden'],
        [site.taskId, 'Seen'],
      ] as const)
        await ok(
          await request('comments', 'POST', { id: uuidv7(), taskId, body: paragraph(text) }),
          201,
        );
      const { data } = await call(secret, 'list_changes', { since: start.data.cursor });
      expect(data.changes.length).toBeGreaterThan(0);
      for (const change of data.changes) expect(change.entity.projectId).toBe(site.projectId);
      expect(JSON.stringify(data.changes)).toContain('Seen');
      expect(JSON.stringify(data.changes)).not.toContain('Hidden');

      await setAccess(agentId, { projectIds: [] });
      expect(
        (await call(secret, 'list_changes', { since: start.data.cursor })).data.changes,
      ).toEqual([]);
    });

    it('applies a new grant from the next request, and a merge gives the target’s', async () => {
      const narrow = await agentWithToken('Narrow');
      const wide = await agentWithToken('Wide');
      await setAccess(narrow.agentId, { access: 'read_comment', projectIds: [site.projectId] });
      expect((await call(narrow.secret, 'list_projects', {})).data.items).toHaveLength(1);
      await setAccess(narrow.agentId, { projectIds: null });
      expect((await call(narrow.secret, 'list_projects', {})).data.items).toHaveLength(2);
      await setAccess(narrow.agentId, { projectIds: [site.projectId] });

      // Merged into a full agent, the narrow agent's token takes the full agent's grant, and
      // its own allowlist goes with it.
      await ok(await request(`agents/${narrow.agentId}/merge`, 'POST', { intoId: wide.agentId }));
      expect((await call(narrow.secret, 'list_projects', {})).data.items).toHaveLength(2);
      expect(
        await sql`SELECT 1 FROM agent_project_scopes WHERE agent_id = ${narrow.agentId}`,
      ).toHaveLength(0);
    });

    it('drops a project purged for good from every allowlist, and keeps a trashed one', async () => {
      const gone = await board('GONE', 'Gone');
      const { secret, agentId } = await agentWithToken('Leftover');
      await setAccess(agentId, { projectIds: [site.projectId, gone.projectId] });
      await ok(await request(`projects/${gone.projectId}`, 'PATCH', { trashed: true }));
      const trashed = agentSchema.parse(
        (
          agentsResponseSchema.parse(await ok(await request(`agents?workspaceId=${workspaceId}`)))
            .agents as Agent[]
        ).find(({ id }) => id === agentId),
      );
      expect(trashed.projectIds?.sort()).toEqual([site.projectId, gone.projectId].sort());
      // Still reached in the trash, so its client is told so.
      expect(await instructions(secret)).toContain('GONE (Gone, in the trash)');
      await ok(await request(`projects/${gone.projectId}`, 'DELETE'));
      expect(
        await sql`SELECT project_id FROM agent_project_scopes WHERE agent_id = ${agentId}`,
      ).toEqual([{ project_id: site.projectId }]);
    });

    it('requires Full access for every instruction write', async () => {
      const { secret, agentId } = await agentWithToken('Writer');
      const edit = { before: null, after: 'Read the queue.' };
      for (const access of ['read_comment', 'contributor']) {
        await setAccess(agentId, { access });
        for (const [name, args] of [
          ['create_project', { name: 'New', instructions: edit.after }],
          ['update_project', { projectId: site.projectId, changes: { instructions: edit } }],
          ['update_workspace_instructions', edit],
          ['update_agent_instructions', edit],
        ] as const) {
          const result = await call(secret, name, { operationId: uuidv7(), ...args });
          expect(result.error).toContain(`cannot use ${name}, which needs Full access`);
        }
      }
    });

    it('allows a scoped agent to edit only its own role and its projects, including on replay', async () => {
      const { secret, agentId } = await agentWithToken('Site editor');
      await setAccess(agentId, { projectIds: [site.projectId] });
      const edit = { before: null, after: 'Read the style guide.' };
      const project = {
        operationId: uuidv7(),
        projectId: site.projectId,
        changes: { instructions: edit },
      };
      expect((await call(secret, 'update_project', project)).data).toMatchObject({
        outcome: 'applied',
        current: { instructions: edit.after },
      });
      expect(
        (
          await call(secret, 'update_project', {
            ...project,
            operationId: uuidv7(),
            projectId: docs.projectId,
          })
        ).error,
      ).toContain('Project not found');
      expect(
        (
          await call(secret, 'update_workspace_instructions', {
            operationId: uuidv7(),
            ...edit,
          })
        ).error,
      ).toContain('needs every project');
      expect(
        (
          await call(secret, 'update_agent_instructions', {
            operationId: uuidv7(),
            ...edit,
            agent: 'site editor',
          })
        ).data.current,
      ).toEqual({ id: agentId, name: 'Site editor', instructions: edit.after });
      await setAccess(agentId, { projectIds: [] });
      expect((await call(secret, 'update_project', project)).error).toContain('Project not found');
      expect(
        (
          await call(secret, 'update_agent_instructions', {
            operationId: uuidv7(),
            agent: agentId,
            before: edit.after,
            after: null,
          })
        ).data.current.instructions,
      ).toBeNull();
    });

    it('compares, clears and replays each instruction layer without reporting it as board activity', async () => {
      const { secret, agentId } = await agentWithToken('Planner');
      const created = await call(secret, 'create_project', {
        operationId: uuidv7(),
        name: 'Launch',
        instructions: '  Prepare release notes.  ',
      });
      const projectId = z.uuid().parse(created.data.current.id);
      expect(created.data.current.instructions).toBe('Prepare release notes.');
      const { cursor } = (await call(secret, 'list_changes', {})).data;
      for (const [name, id, before, text] of [
        ['update_workspace_instructions', workspaceId, null, 'Discuss scope first.'],
        ['update_project', projectId, 'Prepare release notes.', 'Publish the notes.'],
        ['update_agent_instructions', agentId, null, 'Check dependencies.'],
      ] as const) {
        const write = (operationId: string, edit: object) =>
          call(
            secret,
            name,
            name === 'update_project'
              ? { operationId, projectId, changes: { instructions: edit } }
              : { operationId, ...edit },
          );
        const operationId = uuidv7();
        const edit = { before, after: `  ${text}\n` };
        const applied = await write(operationId, edit);
        expect(applied).toMatchObject({
          error: null,
          data: {
            operationId,
            outcome: 'applied',
            conflicts: [],
            current: { id, instructions: text },
          },
        });
        if (name === 'update_workspace_instructions') {
          expect((await call(secret, 'list_workspaces')).data.items[0].instructions).toBe(text);
          expect(await instructions(secret)).toContain(text);
        } else if (name === 'update_project') {
          expect((await call(secret, 'list_projects')).data.items).toContainEqual(
            expect.objectContaining({ id, instructions: text }),
          );
          expect(await instructions(secret)).not.toContain(text);
        } else {
          expect(await instructions(secret)).toContain(text);
        }
        const staleId = uuidv7();
        const stale = await write(staleId, edit);
        expect(stale.data).toMatchObject({
          operationId: staleId,
          outcome: 'conflict',
          conflicts: ['instructions'],
          current: { id, instructions: text },
        });
        const clear = { before: text, after: name === 'update_workspace_instructions' ? null : '' };
        expect((await write(operationId, clear)).error).toContain('already used');
        expect((await write(uuidv7(), clear)).data).toMatchObject({
          outcome: 'applied',
          current: { id, instructions: null },
        });
        expect(await write(operationId, edit)).toEqual(applied);
        expect(await write(staleId, edit)).toEqual(stale);
      }
      // Replaying either outcome returns its old snapshot without changing the cleared text.
      expect((await call(secret, 'list_workspaces')).data.items[0].instructions).toBeNull();
      expect((await call(secret, 'list_projects')).data.items).toContainEqual(
        expect.objectContaining({ id: projectId, instructions: null }),
      );
      expect(await instructions(secret)).not.toContain('Check dependencies.');
      expect(
        (await call(secret, 'list_changes', { since: cursor, includeOwn: true })).data.changes,
      ).toEqual([]);
    });

    it('links a keyless PR with just the task and URL, only for an authorized contributor', async () => {
      const { secret, agentId } = await agentWithToken('PR author');
      const target = await board('SNAP', 'Snapshots');
      const token = 'a-private-repository-token';
      await ok(
        await request(`integrations/github/projects/${target.projectId}`, 'POST', {
          repository: 'Acme/Shared',
          authMode: 'token',
          token,
        }),
        201,
      );
      const args = { task: target.key, url: 'https://github.com/acme/shared/pull/42' };
      const link = () => call(secret, 'link_github', args);
      const github = vi.fn(async () =>
        Response.json({
          number: 42,
          title: 'Fix navigation',
          state: 'open',
          draft: true,
          updated_at: '2026-06-12T12:00:00Z',
          head: { ref: 'fix/navigation', sha: 'a'.repeat(40) },
          base: { repo: { full_name: 'acme/shared' } },
        }),
      );
      vi.stubGlobal('fetch', github);
      try {
        await setAccess(agentId, { access: 'read_comment' });
        expect((await link()).error).toContain('needs Contributor access');
        await setAccess(agentId, { access: 'contributor', projectIds: [site.projectId] });
        expect((await link()).error).toContain('Task not found');
        expect(github).not.toHaveBeenCalled();

        await setAccess(agentId, { projectIds: [target.projectId] });
        const result = await link();
        expect(result.error).toBeNull();
        expect(result.data).toMatchObject({
          txid: expect.any(Number),
          link: {
            title: 'Fix navigation',
            state: 'draft',
            branch: 'fix/navigation',
            url: args.url,
          },
        });
        expect(JSON.stringify(result)).not.toContain(token);
        expect(result.data.link).not.toHaveProperty('headSha');
        expect(result.data.link).not.toHaveProperty('sourceUpdatedAt');
        expect(github).toHaveBeenCalledExactlyOnceWith(
          'https://api.github.com/repos/Acme/Shared/pulls/42',
          expect.objectContaining({
            headers: expect.objectContaining({ Authorization: `Bearer ${token}` }),
            redirect: 'manual',
            signal: expect.any(AbortSignal),
          }),
        );
        expect((await call(secret, 'get_task', { task: target.key })).data.githubLinks).toEqual([
          result.data.link,
        ]);
        expect((await link()).data).toEqual({ link: result.data.link, txid: null });
        expect(
          await sql`SELECT via_agent_id, via_token_name, changes FROM task_activity
          WHERE task_id = ${target.taskId} AND kind = 'updated'`,
        ).toMatchObject([
          {
            via_agent_id: agentId,
            via_token_name: 'PR author',
            changes: [{ field: 'relations', requested: 'draft' }],
          },
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('limits agent edits to role instructions, name and look', async () => {
      const { secret } = await agentWithToken('Curious');
      const response = await mcp(secret, 'tools/list');
      const { result } = z
        .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
        .parse(await response.json());
      expect(result.tools.length).toBeGreaterThan(0);
      expect(result.tools.filter(({ name }) => /agent|access|scope/.test(name))).toEqual([
        { name: 'update_agent_instructions' },
        { name: 'update_agent' },
      ]);
    });
  },
);

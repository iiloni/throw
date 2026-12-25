import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  agentSchema,
  agentsResponseSchema,
  createMcpTokenResponseSchema,
  MAX_AGENT_CHANGES,
  mcpAgentTools,
  mcpTools,
  STARTER_STATUSES,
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
const ADDRESS = 'https://hooks.example.com/s3cret-path?key=t0ken';
const signupResponse = z.object({ user: z.object({ id: z.string() }) });
const toolResult = z.object({
  result: z.object({
    isError: z.boolean().optional(),
    content: z.array(z.object({ type: z.string(), text: z.string() })),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
  }),
});

type Account = { id: string; token: string; workspaceId: string };
type Board = { projectId: string; statuses: string[] };
type Caller = { secret: string; agentId: string };
const outputs = { ...mcpTools, ...mcpAgentTools };
type ToolName = keyof typeof outputs;
type Output<Name extends ToolName> = z.output<(typeof outputs)[Name]['output']>;

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'webhook and agent settings over MCP (THR-332)',
  { timeout: 30_000 },
  () => {
    const database = `throw_mcp_settings_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: Account;
    let stranger: Account;
    let site: Board;
    let docs: Board;
    let lead: Caller;
    let scoped: Caller;
    let named = 0;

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
      const { id } = signupResponse.parse(await response.json()).user;
      const [member] = await sql`SELECT workspace_id FROM workspace_members WHERE user_id = ${id}`;
      return {
        id,
        token: response.headers.get('set-auth-token')!,
        workspaceId: member!.workspace_id as string,
      };
    }
    async function board(key: string, as = owner): Promise<Board> {
      const projectId = uuidv7();
      const statuses = STARTER_STATUSES.map(() => uuidv7());
      await ok(
        await request(
          'projects',
          'POST',
          {
            id: projectId,
            workspaceId: as.workspaceId,
            key,
            name: key,
            color: 'teal',
            icon: null,
            position: `a${key}`,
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
      return { projectId, statuses };
    }
    async function task(on: Board, title: string) {
      const id = uuidv7();
      await ok(
        await request('tasks', 'POST', {
          id,
          projectId: on.projectId,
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
    const move = async (taskId: string, before: string, after: string) =>
      ok(
        await request(`tasks/${taskId}`, 'PATCH', {
          changeId: uuidv7(),
          changes: { statusId: { before, after } },
        }),
      );
    /** An agent with a token pinned to it, narrowed by `access`. */
    async function caller(name: string, access: object = {}, as = owner): Promise<Caller> {
      const made = createMcpTokenResponseSchema.parse(
        await ok(
          await request(
            'mcp-tokens',
            'POST',
            { workspaceId: as.workspaceId, name: `${name} token`, agent: { name } },
            as,
          ),
          201,
        ),
      );
      const agentId = made.agents!.find(({ tokenIds }) => tokenIds.includes(made.metadata.id))!.id;
      if (Object.keys(access).length) await ok(await request(`agents/${agentId}`, 'PATCH', access));
      return { secret: made.token, agentId };
    }
    async function shared(fields: object) {
      return createMcpTokenResponseSchema.parse(
        await ok(
          await request('mcp-tokens', 'POST', {
            workspaceId: owner.workspaceId,
            name: `Harness ${++named}`,
            ...fields,
          }),
          201,
        ),
      ).token;
    }
    async function call<Name extends ToolName>(secret: string, name: Name, args: object = {}) {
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
      const text = await response.text();
      // Whatever a tool answers, it never quotes an address or a signing secret.
      expect(text).not.toMatch(/s3cret|t0ken|throw_whsec_/);
      const { result } = toolResult.parse(JSON.parse(text));
      return {
        error: result.isError ? result.content[0]!.text : null,
        /** What it answered, read as its contract says. Throws for a refusal. */
        get data() {
          return outputs[name].output.parse(result.structuredContent) as Output<Name>;
        },
      };
    }
    const edit = (secret: string, webhookId: string, changes: object, operationId = uuidv7()) =>
      call(secret, 'update_webhook', { operationId, webhookId, changes });
    const editAgent = (secret: string, changes: object, more: object = {}) =>
      call(secret, 'update_agent', { operationId: uuidv7(), changes, ...more });
    async function hook(fields: object = {}, as = owner) {
      return webhookSecretResponseSchema.parse(
        await ok(
          await request(
            'webhooks',
            'POST',
            { workspaceId: as.workspaceId, name: 'Wake', url: ADDRESS, ...fields },
            as,
          ),
          201,
        ),
      ).webhook;
    }
    const settings = async (id: string) =>
      webhooksResponseSchema
        .parse(await ok(await request('webhooks')))
        .webhooks.find((webhook) => webhook.id === id)!;
    const agentSettings = async (id: string) =>
      agentsResponseSchema
        .parse(await ok(await request(`agents?workspaceId=${owner.workspaceId}`)))
        .agents.find((agent) => agent.id === id)!;
    const names = (data: { items: { name: string }[] }) => data.items.map(({ name }) => name);
    const waiting = (id: string) => sql`
      SELECT event, status, change_types, payload -> 'changedFields' AS fields,
        next_attempt_at <= clock_timestamp() + interval '35 seconds' AS soon
      FROM webhook_deliveries WHERE webhook_id = ${id} ORDER BY id`;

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
      site = await board('SITE');
      docs = await board('DOC');
      lead = await caller('Lead');
      scoped = await caller('Scoped', { projectIds: [site.projectId] });
    }, 60_000);
    beforeEach(async () => {
      await sql`DELETE FROM webhooks`;
    });
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    it('lists what a webhook does, with only its receiver’s host', async () => {
      const made = await hook({
        projectId: site.projectId,
        mentionAgentId: lead.agentId,
        agentTrigger: 'project_and_mentions',
        changeTypes: ['comments', 'moved'],
        statusIds: [site.statuses[2]],
        quietWindowSeconds: 60,
      });
      await sql`UPDATE webhooks SET last_delivery_at = now(), last_delivery_status = 'error',
        last_error = ${`Could not reach ${ADDRESS}`} WHERE id = ${made.id}`;
      const { data } = await call(lead.secret, 'list_webhooks');
      expect(data).toEqual({
        items: [
          {
            id: made.id,
            name: 'Wake',
            host: 'hooks.example.com',
            project: { id: site.projectId, key: 'SITE', name: 'SITE', trashed: false },
            agent: { id: lead.agentId, name: 'Lead' },
            agentTrigger: 'project_and_mentions',
            changeTypes: ['moved', 'comments'],
            statusIds: [site.statuses[2]],
            statusNames: [STARTER_STATUSES[2]!.name],
            ignoreTokenWrites: true,
            ignoreIntegrationWrites: false,
            quietWindowSeconds: 60,
            enabled: true,
            lastDelivery: {
              at: expect.any(String),
              outcome: 'error',
              responseStatus: null,
              error: 'The delivery failed. Settings has the details.',
            },
          },
        ],
        nextCursor: null,
      });
      // The owner still reads the whole error in Settings.
      expect((await settings(made.id)).lastError).toContain(ADDRESS);

      const second = await hook({ name: 'Second' });
      const page = (await call(lead.secret, 'list_webhooks', { limit: 1 })).data;
      expect(page).toMatchObject({ items: [{ id: made.id }], nextCursor: made.id });
      expect(
        (await call(lead.secret, 'list_webhooks', { cursor: page.nextCursor })).data.items,
      ).toMatchObject([{ id: second.id, project: null, agent: null, agentTrigger: null }]);
    });

    it('needs Full access, for listing too', async () => {
      const made = await hook({ projectId: site.projectId });
      for (const access of ['read_comment', 'contributor']) {
        const narrow = await caller(`Narrow ${access}`, { access });
        for (const refused of [
          await call(narrow.secret, 'list_webhooks'),
          await edit(narrow.secret, made.id, { enabled: { before: true, after: false } }),
          await editAgent(narrow.secret, { name: { before: `Narrow ${access}`, after: 'Wide' } }),
        ])
          expect(refused.error).toContain('needs Full access');
      }
      expect(await settings(made.id)).toMatchObject({ enabled: true, agentChanges: [] });
    });

    it('reaches only its owner’s webhooks that wake it or stay within its projects', async () => {
      const inside = await hook({ name: 'Inside', projectId: site.projectId });
      const own = await hook({
        name: 'Own mentions here',
        projectId: site.projectId,
        mentionAgentId: scoped.agentId,
      });
      const anywhere = await hook({
        name: 'Own mentions anywhere',
        mentionAgentId: scoped.agentId,
      });
      const both = await hook({
        name: 'Site and own mentions',
        projectId: site.projectId,
        mentionAgentId: scoped.agentId,
        agentTrigger: 'project_and_mentions',
      });
      const outside = [
        await hook({ name: 'Docs', projectId: docs.projectId }),
        await hook({ name: 'Everything' }),
        await hook({ name: 'Mentions anywhere', mentionAgentId: lead.agentId }),
        await hook({
          name: 'Site and mentions anywhere',
          projectId: site.projectId,
          mentionAgentId: lead.agentId,
          agentTrigger: 'project_and_mentions',
        }),
      ];
      const theirs = await hook({ name: 'Theirs' }, stranger);
      expect(names((await call(lead.secret, 'list_webhooks')).data).sort()).toEqual(
        [inside, own, anywhere, both, ...outside].map(({ name }) => name).sort(),
      );
      expect(names((await call(scoped.secret, 'list_webhooks')).data)).toEqual([
        'Inside',
        'Own mentions here',
        'Own mentions anywhere',
        'Site and own mentions',
      ]);
      // One it cannot reach answers just as one that does not exist.
      const off = { enabled: { before: true, after: false } };
      const nowhere = (await edit(scoped.secret, uuidv7(), off)).error;
      expect(nowhere).toContain('Webhook not found in the projects');
      for (const { id } of [...outside, theirs])
        expect((await edit(scoped.secret, id, off)).error).toBe(nowhere);
      expect((await edit(lead.secret, theirs.id, off)).error).toBe('Webhook not found.');
      expect((await edit(scoped.secret, inside.id, off)).data.outcome).toBe('applied');
      expect(await sql`SELECT name FROM webhooks WHERE NOT enabled`).toEqual([{ name: 'Inside' }]);

      // Those that wake it, it can tune, until one is linked to another agent, retries included.
      for (const { id } of [anywhere, both]) {
        const operationId = uuidv7();
        const tuned = (await edit(scoped.secret, id, off, operationId)).data;
        expect(tuned).toMatchObject({ outcome: 'applied', current: { enabled: false } });
        expect((await edit(scoped.secret, id, off, operationId)).data).toEqual(tuned);
        await ok(await request(`webhooks/${id}`, 'PATCH', { mentionAgentId: lead.agentId }));
        expect((await edit(scoped.secret, id, off, operationId)).error).toBe(nowhere);
        await ok(await request(`webhooks/${id}`, 'PATCH', { mentionAgentId: scoped.agentId }));
      }
      // Not one whose project has left its reach, whose name it may not read.
      await ok(
        await request(`agents/${scoped.agentId}`, 'PATCH', { projectIds: [docs.projectId] }),
      );
      expect(names((await call(scoped.secret, 'list_webhooks')).data)).toEqual([
        'Own mentions anywhere',
        'Docs',
      ]);
      await ok(
        await request(`agents/${scoped.agentId}`, 'PATCH', { projectIds: [site.projectId] }),
      );

      const none = await caller('Nowhere', { projectIds: [] });
      expect((await call(none.secret, 'list_webhooks')).data.items).toEqual([]);
    });

    it('takes no address, secret, target or quiet mode, and cannot create, delete or test', async () => {
      const made = await hook({ projectId: site.projectId });
      const [before] = await sql`SELECT * FROM webhooks WHERE id = ${made.id}`;
      for (const [field, after] of Object.entries({
        url: 'https://elsewhere.example.com/',
        projectId: null,
        mentionAgentId: lead.agentId,
        agentTrigger: 'mentions',
        workspaceId: stranger.workspaceId,
        encryptedSecret: 'x',
      })) {
        const refused = await edit(lead.secret, made.id, { [field]: { before: null, after } });
        expect(refused.error, field).toContain(field);
      }
      expect((await sql`SELECT * FROM webhooks WHERE id = ${made.id}`)[0]).toEqual(before);
      const listed = await app.request(`${origin}/api/mcp`, {
        method: 'POST',
        headers: {
          Host: 'localhost:3000',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${lead.secret}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      const { result } = z
        .object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) })
        .parse(await listed.json());
      expect(
        result.tools.map(({ name }) => name).filter((name) => /webhook|quiet/.test(name)),
      ).toEqual(['list_webhooks', 'update_webhook']);
    });

    it('does to what waits exactly what the same change in Settings does', async () => {
      const fields = {
        projectId: site.projectId,
        ignoreTokenWrites: false,
        quietWindowSeconds: 600,
      };
      const viaSettings = await hook({ ...fields, name: 'Settings' });
      const viaMcp = await hook({ ...fields, name: 'MCP' });
      const [backlog, active, done] = site.statuses as [string, string, string];
      const moved = await task(site, 'Moves');
      await task(site, 'Only made');
      await sql`UPDATE webhook_deliveries SET attempts = 1 WHERE webhook_id IN (${viaSettings.id}, ${viaMcp.id})`;
      await move(moved, backlog, active);
      await call(lead.secret, 'create_task', {
        operationId: uuidv7(),
        projectId: site.projectId,
        title: 'By an agent',
      });
      expect(await waiting(viaMcp.id)).toHaveLength(4);
      const steps: [object, object][] = [
        [{ quietWindowSeconds: 30 }, { quietWindowSeconds: { before: 600, after: 30 } }],
        [{ ignoreTokenWrites: true }, { ignoreTokenWrites: { before: false, after: true } }],
        [
          { statusIds: [done], changeTypes: ['moved', 'comments'] },
          {
            statusIds: { before: null, after: [done] },
            changeTypes: { before: null, after: ['comments', 'moved'] },
          },
        ],
      ];
      const counts = [];
      for (const [body, changes] of steps) {
        await ok(await request(`webhooks/${viaSettings.id}`, 'PATCH', body));
        expect((await edit(lead.secret, viaMcp.id, changes)).data.outcome).toBe('applied');
        const left = await waiting(viaMcp.id);
        expect(left).toEqual(await waiting(viaSettings.id));
        counts.push(left.length);
      }
      // The window brings them forward, the agent's write goes, then the unfollowed move.
      expect(counts).toEqual([4, 3, 2]);
      const {
        id: _a,
        name: _b,
        createdAt: _c,
        agentChanges: _d,
        ...one
      } = await settings(viaSettings.id);
      expect(await settings(viaMcp.id)).toMatchObject(one);
    });

    it('refuses the filters Settings refuses, changing nothing', async () => {
      const mentions = await hook({ mentionAgentId: lead.agentId });
      expect(
        (await edit(lead.secret, mentions.id, { changeTypes: { before: null, after: ['moved'] } }))
          .error,
      ).toContain('not to an agent’s mentions alone');
      const everywhere = await hook();
      const statusIds = { before: null, after: [site.statuses[0]] };
      expect((await edit(lead.secret, everywhere.id, { statusIds })).error).toContain(
        'Choose a project',
      );
      const inDocs = await hook({ projectId: docs.projectId });
      expect((await edit(lead.secret, inDocs.id, { statusIds })).error).toContain(
        'statuses of the webhook’s project',
      );
      expect(await sql`SELECT 1 FROM agent_changes WHERE webhook_id IS NOT NULL`).toHaveLength(0);
    });

    it('refuses a stale edit whole, and takes lists in any order', async () => {
      const made = await hook({ projectId: site.projectId, changeTypes: ['moved', 'comments'] });
      const stale = await edit(lead.secret, made.id, {
        name: { before: 'Wake', after: 'Renamed' },
        quietWindowSeconds: { before: 30, after: 60 },
      });
      expect(stale.data).toMatchObject({
        outcome: 'conflict',
        conflicts: ['quietWindowSeconds'],
        current: { name: 'Wake', quietWindowSeconds: 0 },
      });
      expect(await settings(made.id)).toMatchObject({ name: 'Wake', agentChanges: [] });
      const same = await edit(lead.secret, made.id, {
        changeTypes: { before: ['comments', 'moved'], after: ['comments', 'moved'] },
      });
      expect(same.data.outcome).toBe('applied');
      expect((await settings(made.id)).agentChanges).toEqual([]);
    });

    it('describes a webhook retargeted while the edit waited as it is now', async () => {
      const made = await hook({ projectId: site.projectId });
      let waiting: ReturnType<typeof edit> | undefined;
      await sql.begin(async (tx) => {
        await tx`UPDATE webhooks SET project_id = ${docs.projectId} WHERE id = ${made.id}`;
        waiting = edit(lead.secret, made.id, { name: { before: 'Stale', after: 'New' } });
        await vi.waitFor(
          async () => {
            const blocked = await control`SELECT 1 FROM pg_stat_activity
              WHERE datname = ${database} AND wait_event_type = 'Lock'`;
            expect(blocked).toHaveLength(1);
          },
          { timeout: 5_000 },
        );
      });
      expect((await waiting!).data).toMatchObject({
        outcome: 'conflict',
        current: { project: { id: docs.projectId } },
      });
    });

    it('answers a retry as before, only while the webhook stays in reach', async () => {
      const made = await hook({ projectId: site.projectId });
      const operationId = uuidv7();
      const changes = { enabled: { before: true, after: false } };
      const first = (await edit(scoped.secret, made.id, changes, operationId)).data;
      await ok(await request(`webhooks/${made.id}`, 'PATCH', { enabled: true }));
      expect((await edit(scoped.secret, made.id, changes, operationId)).data).toEqual(first);
      expect(await settings(made.id)).toMatchObject({ enabled: true });
      expect((await settings(made.id)).agentChanges).toHaveLength(1);
      expect(
        (await edit(scoped.secret, made.id, { name: { before: 'Wake', after: 'X' } }, operationId))
          .error,
      ).toContain('already used');

      // Moved out of the agent's projects, and then the agent moved after it: the saved answer
      // names a project it no longer reaches.
      await ok(await request(`webhooks/${made.id}`, 'PATCH', { projectId: docs.projectId }));
      expect((await edit(scoped.secret, made.id, changes, operationId)).error).toContain(
        'not found',
      );
      await ok(
        await request(`agents/${scoped.agentId}`, 'PATCH', { projectIds: [docs.projectId] }),
      );
      expect((await edit(scoped.secret, made.id, changes, operationId)).error).toContain(
        'not found',
      );
      await ok(
        await request(`agents/${scoped.agentId}`, 'PATCH', { projectIds: [site.projectId] }),
      );
    });

    it('warns when a change lets an agent wake itself', async () => {
      const follow = { ignoreTokenWrites: { before: true, after: false } };
      const plain = await hook({ projectId: site.projectId });
      expect((await edit(lead.secret, plain.id, follow)).data.notice).toContain('loop');
      // Not again for something else, but again when turning it back on starts it.
      const off = await edit(lead.secret, plain.id, { enabled: { before: true, after: false } });
      expect(off.data.notice).toBeUndefined();
      const on = await edit(lead.secret, plain.id, { enabled: { before: false, after: true } });
      expect(on.data.notice).toContain('loop');
      // A linked webhook never sends its agent's own writes.
      const linked = await hook({
        projectId: site.projectId,
        mentionAgentId: lead.agentId,
        agentTrigger: 'project_and_mentions',
      });
      const linkedEdit = (await edit(lead.secret, linked.id, follow)).data;
      expect(linkedEdit).toMatchObject({ outcome: 'applied' });
      expect(linkedEdit.notice).toBeUndefined();
    });

    it('keeps the latest changes for Settings, under the agent’s name now', async () => {
      const made = await hook({ projectId: site.projectId });
      const helper = await caller('Helper');
      for (let i = 0; i < MAX_AGENT_CHANGES + 2; i++)
        await edit(helper.secret, made.id, {
          quietWindowSeconds: { before: i, after: i + 1 },
          ...(i === 0 ? { statusIds: { before: null, after: [site.statuses[0]] } } : {}),
        });
      const { agentChanges } = await settings(made.id);
      expect(agentChanges).toHaveLength(MAX_AGENT_CHANGES);
      expect(agentChanges[0]).toMatchObject({
        agent: { id: helper.agentId, name: 'Helper' },
        viaTokenName: 'Helper token',
        fields: [
          {
            field: 'quietWindowSeconds',
            before: MAX_AGENT_CHANGES + 1,
            after: MAX_AGENT_CHANGES + 2,
          },
        ],
      });
      // The answer to an edit in Settings carries them too.
      expect(
        await ok(await request(`webhooks/${made.id}`, 'PATCH', { quietWindowSeconds: 0 })),
      ).toMatchObject({ webhook: { agentChanges } });

      await ok(await request(`agents/${helper.agentId}/merge`, 'POST', { intoId: lead.agentId }));
      expect((await settings(made.id)).agentChanges[0]?.agent).toEqual({
        id: lead.agentId,
        name: 'Lead',
      });
      await ok(await request(`webhooks/${made.id}`, 'DELETE'), 204);
      expect(await sql`SELECT 1 FROM agent_changes WHERE webhook_id = ${made.id}`).toHaveLength(0);
    });

    it('undoes a change in Settings only while nothing newer replaced it', async () => {
      const made = await hook({ projectId: site.projectId });
      await edit(lead.secret, made.id, {
        quietWindowSeconds: { before: 0, after: 30 },
        statusIds: { before: null, after: [site.statuses[1], site.statuses[0]] },
      });
      const undoes = (await settings(made.id)).agentChanges[0]!.id;
      const undo = { quietWindowSeconds: 0, statusIds: null, undoes };
      await ok(await request(`webhooks/${made.id}`, 'PATCH', { quietWindowSeconds: 300 }));
      expect(await ok(await request(`webhooks/${made.id}`, 'PATCH', undo), 409)).toMatchObject({
        error: expect.stringContaining('changed again since'),
      });
      expect(await settings(made.id)).toMatchObject({ quietWindowSeconds: 300 });
      await ok(await request(`webhooks/${made.id}`, 'PATCH', { quietWindowSeconds: 30 }));
      // Another webhook's change, or one no longer kept, undoes nothing either.
      const other = await hook({ quietWindowSeconds: 30 });
      await ok(await request(`webhooks/${other.id}`, 'PATCH', undo), 409);
      await ok(await request(`webhooks/${made.id}`, 'PATCH', { undoes }), 400);
      await ok(await request(`webhooks/${made.id}`, 'PATCH', undo));
      expect(await settings(made.id)).toMatchObject({ quietWindowSeconds: 0, statusIds: null });

      const own = await caller('Undone');
      await editAgent(own.secret, { color: { before: null, after: 'teal' } });
      const [change] = (await agentSettings(own.agentId)).agentChanges;
      const back = { color: null, undoes: change!.id };
      await ok(await request(`agents/${own.agentId}`, 'PATCH', { color: 'pink' }));
      await ok(await request(`agents/${own.agentId}`, 'PATCH', back), 409);
      expect(await agentSettings(own.agentId)).toMatchObject({ color: 'pink' });
      await ok(await request(`agents/${own.agentId}`, 'PATCH', { color: 'teal' }));
      expect(await ok(await request(`agents/${own.agentId}`, 'PATCH', back))).toMatchObject({
        color: null,
      });
    });

    it('gives a name to only one of two agents that ask at once', async () => {
      const pair = [await caller('Racer one'), await caller('Racer two')];
      const answers = await Promise.all([
        editAgent(pair[0]!.secret, { name: { before: 'Racer one', after: 'Winner' } }),
        editAgent(pair[1]!.secret, { name: { before: 'Racer two', after: 'winner' } }),
      ]);
      expect(answers.filter(({ error }) => error?.includes('is already the name'))).toHaveLength(1);
      expect(await sql`SELECT 1 FROM agents WHERE lower(name) = 'winner'`).toHaveLength(1);
    });

    it('edits its own name and look, whatever projects it reaches', async () => {
      const own = await caller('Drafty', { projectIds: [] });
      const { data } = await editAgent(own.secret, {
        name: { before: 'Drafty', after: 'Drafter' },
        subtitle: { before: null, after: ' Writes drafts ' },
        color: { before: null, after: 'teal' },
        icon: { before: null, after: 'rocket' },
      });
      expect(data).toMatchObject({
        outcome: 'applied',
        current: {
          id: own.agentId,
          name: 'Drafter',
          subtitle: 'Writes drafts',
          color: 'teal',
          icon: 'rocket',
        },
      });
      const saved = await agentSettings(own.agentId);
      expect(saved).toMatchObject({ ...data.current, access: 'full', projectIds: [] });
      expect(saved.agentChanges).toMatchObject([
        {
          agent: { id: own.agentId, name: 'Drafter' },
          fields: [
            { field: 'name', before: 'Drafty', after: 'Drafter' },
            { field: 'subtitle', before: null, after: 'Writes drafts' },
            { field: 'color', before: null, after: 'teal' },
            { field: 'icon', before: null, after: 'rocket' },
          ],
        },
      ]);
      const stale = await editAgent(own.secret, { color: { before: 'red', after: 'blue' } });
      expect(stale.data).toMatchObject({ outcome: 'conflict', current: { color: 'teal' } });
      expect(
        (await editAgent(own.secret, { icon: { before: 'rocket', after: 'custom:abc' } })).error,
      ).toBeTruthy();
      // What decides its access is not among the changes it can ask for.
      for (const field of ['access', 'projectIds', 'paused', 'instructions', 'agentScope'])
        expect(
          (await editAgent(own.secret, { [field]: { before: null, after: 'full' } })).error,
        ).toContain(field);
    });

    it('refuses a name that another agent or a person has, in any case', async () => {
      const own = await caller('Clasher');
      for (const after of ['Lead', 'lEAD', 'Owner', 'owner']) {
        const { error } = await editAgent(own.secret, { name: { before: 'Clasher', after } });
        expect(error).toContain(`“${after}” is already the name`);
      }
      expect(await agentSettings(own.agentId)).toMatchObject({ name: 'Clasher', agentChanges: [] });
      // Its own name in another case is no clash.
      expect(
        (await editAgent(own.secret, { name: { before: 'Clasher', after: 'CLASHER' } })).data
          .outcome,
      ).toBe('applied');
    });

    it('edits another agent only over a shared token with every project', async () => {
      const target = agentSchema.parse(
        await ok(
          await request('agents', 'POST', { workspaceId: owner.workspaceId, name: 'Target' }),
          201,
        ),
      ).id;
      const theirs = agentSchema.parse(
        await ok(
          await request(
            'agents',
            'POST',
            { workspaceId: stranger.workspaceId, name: 'Foreign' },
            stranger,
          ),
          201,
        ),
      ).id;
      const color = { color: { before: null, after: 'pink' } };
      expect((await editAgent(lead.secret, color, { agent: 'Target' })).error).toContain(
        'pinned token',
      );
      const all = await shared({ agentScope: 'all' });
      const some = await shared({
        agentScope: 'selected',
        allowedAgentIds: [lead.agentId, scoped.agentId],
      });
      expect((await editAgent(some, color, { asAgent: 'Lead', agent: 'Target' })).error).toContain(
        'cannot act as',
      );
      expect((await editAgent(all, color, { asAgent: 'Lead', agent: theirs })).error).toContain(
        'cannot act as',
      );
      expect((await editAgent(all, color, { asAgent: 'Scoped', agent: target })).error).toBe(
        'Editing another agent’s name and look needs every project.',
      );
      const operationId = uuidv7();
      const args = { asAgent: 'Lead', agent: target, operationId };
      const rename = { ...color, name: { before: 'Target', after: 'Retargeted' } };
      // By name, a retry after the rename would not find it.
      expect((await editAgent(all, rename, { ...args, agent: 'Target' })).error).toContain(
        'pass agent as its UUID',
      );
      const first = await editAgent(all, rename, args);
      expect(first.data).toMatchObject({ outcome: 'applied', current: { name: 'Retargeted' } });
      expect((await editAgent(all, rename, args)).data).toEqual(first.data);
      expect((await editAgent(all, rename, { ...args, asAgent: 'Target' })).error).toContain(
        'cannot act as',
      );
      expect((await editAgent(all, rename, { ...args, asAgent: 'Retargeted' })).error).toContain(
        'already used',
      );
      expect((await agentSettings(target)).agentChanges).toMatchObject([
        { agent: { id: lead.agentId, name: 'Lead' } },
      ]);
      expect((await call(all, 'list_agents')).data.agents).toContainEqual(
        expect.objectContaining({ id: target, name: 'Retargeted', color: 'pink', icon: null }),
      );
      // Losing a project afterwards also ends its retries for another agent.
      await ok(await request(`agents/${lead.agentId}`, 'PATCH', { projectIds: [site.projectId] }));
      expect((await editAgent(all, rename, args)).error).toContain('needs every project');
      await ok(await request(`agents/${lead.agentId}`, 'PATCH', { projectIds: null }));
    });
  },
);

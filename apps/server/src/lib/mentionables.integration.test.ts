import { randomUUID } from 'node:crypto';
import {
  API_PROTOCOL_HEADER,
  agentSchema,
  createMcpTokenResponseSchema,
  mentionablesResponseSchema,
} from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const testPostgres = process.env.THROW_TEST_POSTGRES;
const origin = 'http://localhost:3000';
const signupResponse = z.object({ user: z.object({ id: z.string() }) });

type Account = { id: string; token: string };

// Run inside the worktree stack. The suite migrates and drops its own empty database.
describe.skipIf(!testPostgres)(
  'Mentionable agents reached through shared tokens (THR-250)',
  { timeout: 30_000 },
  () => {
    const database = `throw_mentionables_test_${randomUUID().replaceAll('-', '')}`;
    let control: postgres.Sql;
    let sql: postgres.Sql;
    let app: AppType;
    let owner: Account;
    let colleague: Account;
    let workspaceId: string;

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
    async function agent(name: string, as = owner) {
      return agentSchema.parse(
        await ok(await request('agents', 'POST', { workspaceId, name }, as), 201),
      ).id;
    }
    async function token(fields: object, as = owner) {
      const made = createMcpTokenResponseSchema.parse(
        await ok(
          await request('mcp-tokens', 'POST', { workspaceId, name: 'Harness', ...fields }, as),
          201,
        ),
      );
      return made.metadata.id;
    }
    const revoke = async (id: string, as = owner) =>
      ok(await request(`mcp-tokens/${id}`, 'DELETE', undefined, as), 204);
    /** Each named agent's `connected`, as the `@` picker reads it. */
    async function connected(...ids: string[]) {
      const { mentionables } = mentionablesResponseSchema.parse(
        await ok(await request(`workspaces/${workspaceId}/mentionables`)),
      );
      return ids.map((id) => mentionables.find((item) => item.id === id)?.connected);
    }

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
      colleague = await signUp('Colleague');
      [{ workspace_id: workspaceId }] = (await sql`
        SELECT workspace_id FROM workspace_members WHERE user_id = ${owner.id}
      `) as unknown as [{ workspace_id: string }];
      // A second member, whose tokens must never connect the owner's agents.
      await sql`
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES (${workspaceId}, ${colleague.id}, 'member')
      `;
    }, 60_000);
    afterAll(async () => {
      await sql?.end();
      if (control) {
        await control`DROP DATABASE IF EXISTS ${control(database)}`;
        await control.end();
      }
      vi.unstubAllEnvs();
    });

    it('connects an agent pinned to a token, and none without one', async () => {
      const pinned = await agent('Pinned');
      const idle = await agent('Idle');
      expect(await connected(pinned, idle)).toEqual([false, false]);
      const made = await token({ agentScope: 'pinned', agent: { id: pinned } });
      expect(await connected(pinned, idle)).toEqual([true, false]);
      await revoke(made);
      expect(await connected(pinned, idle)).toEqual([false, false]);
    });

    it('connects a selected token’s agents, with or without a default', async () => {
      const first = await agent('Selected first');
      const second = await agent('Selected second');
      const left = await agent('Selected left out');
      const bare = await token({ agentScope: 'selected', allowedAgentIds: [first, second] });
      expect(await connected(first, second, left)).toEqual([true, true, false]);
      await revoke(bare);
      expect(await connected(first, second, left)).toEqual([false, false, false]);

      const withDefault = await token({
        agentScope: 'selected',
        allowedAgentIds: [first, second],
        agent: { id: second },
      });
      expect(await connected(first, second, left)).toEqual([true, true, false]);

      // Changing its agents changes who is connected.
      await ok(
        await request(`mcp-tokens/${withDefault}`, 'PATCH', {
          agentScope: 'selected',
          allowedAgentIds: [left],
        }),
      );
      expect(await connected(first, second, left)).toEqual([false, false, true]);
      await revoke(withDefault);
    });

    it('connects every agent of the owner’s through an all token, but no one else’s', async () => {
      const mine = await agent('Mine');
      const theirs = await agent('Theirs', colleague);
      const all = await token({ agentScope: 'all' });
      expect(await connected(mine, theirs)).toEqual([true, false]);
      await revoke(all);
      expect(await connected(mine, theirs)).toEqual([false, false]);

      // The colleague's all token connects their agents, never the owner's.
      const colleagues = await token({ agentScope: 'all' }, colleague);
      expect(await connected(mine, theirs)).toEqual([false, true]);
      await revoke(colleagues, colleague);
    });

    it('does not count a token in another workspace', async () => {
      const here = await agent('Here');
      const [{ workspace_id: elsewhere }] = (await sql`
        SELECT workspace_id FROM workspace_members WHERE user_id = ${colleague.id}
          AND workspace_id <> ${workspaceId}
      `) as unknown as [{ workspace_id: string }];
      await sql`
        INSERT INTO workspace_members (workspace_id, user_id, role)
        VALUES (${elsewhere}, ${owner.id}, 'member')
      `;
      const away = createMcpTokenResponseSchema.parse(
        await ok(
          await request('mcp-tokens', 'POST', {
            workspaceId: elsewhere,
            name: 'Away',
            agentScope: 'all',
          }),
          201,
        ),
      ).metadata.id;
      expect(await connected(here)).toEqual([false]);
      await revoke(away);
    });
  },
);

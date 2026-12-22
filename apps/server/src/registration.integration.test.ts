import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, createInviteResponseSchema, INVITE_HEADER } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from './app';
import { migrationsFolder } from './db/migrations';

const signupResponse = z.object({ user: z.object({ id: z.string(), role: z.string() }) });
const refusal = z.object({ message: z.string() });
const testPostgres = process.env.THROW_TEST_POSTGRES;

const BAD_INVITE = 'This invite is invalid, expired or already used.';
const CLOSED = 'This server is not accepting new accounts. Ask its admin for an invite.';

// Each mode starts the server from its environment on its own empty database.
describe.skipIf(!testPostgres).each([
  { configured: undefined, mode: 'closed' },
  { configured: 'closed', mode: 'closed' },
  // An older name for closed, which deployed Compose files still pass.
  { configured: 'invite', mode: 'closed' },
  { configured: 'open', mode: 'open' },
])('sign-up with REGISTRATION=$configured', { timeout: 30_000 }, ({ configured, mode }) => {
  const database = `throw_registration_test_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let first: { role: string; token: string };

  function request(path: string, method: string, body?: unknown, headers = {}) {
    return app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const signup = (
    invite?: string,
    email = `${randomUUID()}@example.com`,
    password = 'password123',
  ) =>
    request(
      'auth/sign-up/email',
      'POST',
      { name: 'Guest', email, password },
      invite === undefined ? {} : { [INVITE_HEADER]: invite },
    );
  const asAdmin = (path: string, method: string, body?: unknown) =>
    request(`admin/${path}`, method, body, { Authorization: `Bearer ${first.token}` });
  async function issue() {
    const response = await asAdmin('invites', 'POST', { label: 'Guest' });
    expect(response.status).toBe(201);
    const { invite, token } = createInviteResponseSchema.parse(await response.json());
    return { id: invite.id, token };
  }
  async function expectRefused(response: Response, message: string) {
    expect(response.status).toBe(403);
    expect(refusal.parse(await response.json()).message).toBe(message);
  }
  async function users() {
    const [row] = await sql`SELECT count(*)::int AS total FROM "user"`;
    return row!.total as number;
  }
  const claim = (id: string) => sql`SELECT used_at, used_by FROM invites WHERE id=${id}`;

  beforeAll(async () => {
    control = postgres(testPostgres!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(testPostgres!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', configured);
    vi.resetModules();
    const client = await import('./db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    app = (await import('./app')).createApp();
    const response = await signup();
    expect(response.status, await response.clone().text()).toBe(200);
    first = {
      role: signupResponse.parse(await response.json()).user.role,
      token: response.headers.get('set-auth-token')!,
    };
  }, 60_000);
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  it('makes the first account, as admin', () => {
    expect(first.role).toBe('admin');
  });

  it(`${mode === 'open' ? 'makes' : 'refuses'} an account without an invite`, async () => {
    const before = await users();
    const response = await signup();
    if (mode === 'open') {
      expect(response.status).toBe(200);
      expect(signupResponse.parse(await response.json()).user.role).toBe('user');
    } else {
      await expectRefused(response, CLOSED);
      expect(await users()).toBe(before);
    }
  });

  it('makes one account from a good invite', async () => {
    const { id, token } = await issue();
    const response = await signup(token);
    expect(response.status, await response.clone().text()).toBe(200);
    const { user } = signupResponse.parse(await response.json());
    expect(user.role).toBe('user');
    expect(await claim(id)).toMatchObject([{ used_at: expect.any(String), used_by: user.id }]);
    await expectRefused(await signup(token), BAD_INVITE);
  });

  it('refuses an invalid, expired or revoked invite', async () => {
    const expired = await issue();
    await sql`UPDATE invites SET expires_at=now() WHERE id=${expired.id}`;
    const revoked = await issue();
    expect((await asAdmin(`invites/${revoked.id}`, 'DELETE')).status).toBe(200);
    const before = await users();
    for (const token of ['', 'short', 'A'.repeat(43), expired.token, revoked.token]) {
      await expectRefused(await signup(token), BAD_INVITE);
    }
    expect(await users()).toBe(before);
  });

  it('leaves a good invite unused when the sign-up is refused', async () => {
    const { id, token } = await issue();
    const [existing] = await sql`SELECT email FROM "user" LIMIT 1`;
    expect((await signup(token, existing!.email)).ok).toBe(false);
    expect((await signup(token, undefined, 'short')).ok).toBe(false);
    expect(await claim(id)).toMatchObject([{ used_at: null, used_by: null }]);
    expect((await signup(token)).status).toBe(200);
  });
});

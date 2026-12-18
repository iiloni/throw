import { Hono } from 'hono';
import { afterEach, expect, test, vi } from 'vitest';
import { verifyMcpToken } from '../lib/mcpTokens';
import { mcpEndpoint } from './http';

vi.mock('../env', async (original) => ({
  env: {
    ...(await original<typeof import('../env')>()).env,
    BETTER_AUTH_URL: 'https://throw.example',
    NODE_ENV: 'test',
  },
}));
vi.mock('../lib/mcpTokens', () => ({ verifyMcpToken: vi.fn() }));
vi.mock('./server', () => ({ throwMcpServer: vi.fn() }));

const verify = vi.mocked(verifyMcpToken);

function testClient() {
  const app = new Hono().get(
    '/api/mcp',
    mcpEndpoint(
      (c) => c.req.header('test-ip') ?? null,
      async (_c, next) => await next(),
    ),
  );
  return (address: string, token?: string) =>
    app.request('/api/mcp', {
      headers: {
        Host: 'throw.example',
        'test-ip': address,
        ...(token ? { Authorization: token } : {}),
      },
    });
}

afterEach(() => {
  vi.restoreAllMocks();
  verify.mockReset();
});

test('limits one IP before looking up credentials and expires its request count', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(30_000);
  verify.mockResolvedValue(null);
  const request = testClient();
  for (let count = 0; count < 240; count++) expect((await request('192.0.2.1')).status).toBe(401);
  const limited = await request('192.0.2.1');
  expect(limited.status).toBe(429);
  expect(limited.headers.get('Retry-After')).toBe('30');
  expect(verify).toHaveBeenCalledTimes(240);
  expect((await request('192.0.2.2')).status).toBe(401);
  clock.mockReturnValue(60_000);
  expect((await request('192.0.2.1')).status).toBe(401);
});

test('limits a token across IPs without limiting other tokens on the same IP', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(0);
  verify.mockImplementation(async (token) => ({
    tokenId: token!,
    userId: 'user',
    workspaceId: 'workspace',
    viaTokenName: 'Agent',
    viaAgentId: 'agent',
    agentName: 'Agent',
    access: 'full' as const,
    projectIds: null,
  }));
  const request = testClient();
  for (let count = 0; count < 120; count++)
    expect((await request('192.0.2.1', 'first')).status).toBe(405);
  expect((await request('192.0.2.2', 'first')).status).toBe(429);
  expect((await request('192.0.2.2', 'second')).status).toBe(405);
});

test('refuses a credential whose agent is paused, naming the agent, without a sign-in challenge', async () => {
  verify.mockResolvedValue({ paused: 'Reviewer', tokenId: '0199a0a0-0000-7000-8000-000000000001' });
  const response = await testClient()('192.0.2.1', 'Bearer x');
  expect(response.status).toBe(403);
  expect(response.headers.get('WWW-Authenticate')).toBeNull();
  expect(((await response.json()) as { error: string }).error).toContain('“Reviewer” is paused');
});

test('lets a shared token through while one of its agents is paused, refusing per call', async () => {
  verify.mockResolvedValue({
    tokenId: '0199a0a0-0000-7000-8000-000000000002',
    userId: 'user',
    workspaceId: 'workspace',
    viaTokenName: 'Harness',
    agentScope: 'selected',
    defaultAgentId: null,
  });
  // Through to the method check, which a GET fails, rather than refused for a paused agent.
  expect((await testClient()('192.0.2.3', 'Bearer x')).status).toBe(405);
});

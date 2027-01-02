import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { type APIRequestContext, expect, type Page, test } from './fixtures';
import { APP_LOAD_TIMEOUT, createAccount, postMcp, signUp } from './helpers';

const CALLBACK = 'https://connector.example/callback';
const verifier = 'v'.repeat(43);
const challenge = createHash('sha256').update(verifier).digest('base64url');

type Account = Awaited<ReturnType<typeof createAccount>>;

const grantsOf = z.object({
  grants: z.array(z.object({ id: z.string(), name: z.string(), workspaceId: z.string() })),
});

let registration: Promise<string> | undefined;

/** Registers the client once per worker: registrations are limited to a few a minute. */
function claudeClient(request: APIRequestContext) {
  registration ??= (async () => {
    const registered = await request.post('/api/oauth/register', {
      data: { client_name: 'Claude', redirect_uris: [CALLBACK] },
    });
    expect(registered.status(), await registered.text()).toBe(201);
    return z.object({ client_id: z.string() }).parse(await registered.json()).client_id;
  })();
  return registration;
}

/** The MCP resource as the server names itself, which need not be the address tests use. */
async function mcpResource(request: APIRequestContext) {
  const response = await request.get('/.well-known/oauth-protected-resource');
  return z.object({ resource: z.string() }).parse(await response.json()).resource;
}

/**
 * Starts a connection as an MCP client does and returns its consent request. The browser is not
 * sent through the authorize redirect: a development server may name itself by another host,
 * where this origin's account and cookie would not follow. The cookie binding the request to
 * this browser is kept all the same.
 */
async function startConnection(page: Page) {
  const { request } = page;
  const client_id = await claudeClient(request);
  const resource = await mcpResource(request);
  const authorized = await request.get('/api/oauth/authorize', {
    maxRedirects: 0,
    params: {
      client_id,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
      response_type: 'code',
      state: 'opaque state',
    },
  });
  expect(authorized.status(), await authorized.text()).toBe(302);
  const requestId = new URL(authorized.headers().location ?? '').searchParams.get('requestId');
  return { clientId: client_id, resource, consent: `/oauth/consent?requestId=${requestId}` };
}

/** Stands in for the client's own page and notes where the browser was sent. */
async function watchCallback(page: Page) {
  const arrivals: URL[] = [];
  const referrers: (string | undefined)[] = [];
  await page.route('https://connector.example/**', async (route) => {
    const request = route.request();
    arrivals.push(new URL(request.url()));
    referrers.push(request.headers().referer);
    await route.fulfill({ contentType: 'text/html', body: '<h1>Back at the connector</h1>' });
  });
  return { arrivals, referrers };
}

async function arriveAtCallback(page: Page, arrivals: URL[]) {
  await expect(page.getByRole('heading', { name: 'Back at the connector' })).toBeVisible();
  const [arrived] = arrivals;
  if (!arrived) throw new Error('The browser never reached the callback');
  expect(arrived.origin + arrived.pathname).toBe(CALLBACK);
  return arrived.searchParams;
}

async function exchange(
  request: APIRequestContext,
  connection: { clientId: string; resource: string },
  code: string,
) {
  return request.post('/api/oauth/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      client_id: connection.clientId,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
      resource: connection.resource,
    },
  });
}

async function connectedApps(request: APIRequestContext, account: Account) {
  const response = await request.get('/api/mcp-oauth/grants', { headers: account.headers });
  expect(response.ok()).toBeTruthy();
  return grantsOf.parse(await response.json()).grants;
}

async function createWorkspace(request: APIRequestContext, account: Account, name: string) {
  const response = await request.post('/api/workspaces', {
    headers: account.headers,
    data: { id: uuidv7(), name, position: 'a1' },
  });
  expect(response.ok(), await response.text()).toBeTruthy();
}

/** A version 7 id, as clients make for the rows they create. */
function uuidv7() {
  const hex =
    Date.now().toString(16).padStart(12, '0') + randomUUID().replaceAll('-', '').slice(12);
  const id = `${hex.slice(0, 12)}7${hex.slice(13)}`;
  return id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

const form = (page: Page) => page.getByRole('form', { name: 'Connect Claude' });

/** Signs a second account in on this device through the page that holds the request. */
async function signIn(page: Page, account: Account) {
  await page.getByLabel('Email').fill(account.email, { timeout: APP_LOAD_TIMEOUT });
  await page.getByLabel('Password').fill('password123');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

test('approves one workspace under a chosen name and returns the code to the app', async ({
  page,
}) => {
  const account = await signUp(page);
  await createWorkspace(page.request, account, 'Studio');
  const connection = await startConnection(page);
  const { arrivals, referrers } = await watchCallback(page);
  // The development server sends no policies; these are production's that bear on leaving.
  await page.route('**/oauth/consent?*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        'content-security-policy': "form-action 'self'; frame-ancestors 'none'",
        'referrer-policy': 'same-origin',
      },
    });
  });
  await page.goto(connection.consent);

  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(form(page)).toContainText(
    'Full-access agents can also edit instructions, webhook delivery settings and agents’ names and looks',
  );
  await expect(page.getByText('This app chose its own name.')).toBeVisible();
  await expect(page.getByText('connector.example', { exact: true })).toBeVisible();
  await expect(page.getByText(/\/api\/mcp$/)).toBeVisible();
  await expect(page.getByRole('button', { name: `Signed in as ${account.email}` })).toBeVisible();
  const name = page.getByLabel('Connection name');
  await expect(name).toHaveValue('Claude');
  await name.fill('Claude on my laptop');
  await expect(page.getByText('through its agent.')).toBeVisible();

  // With two workspaces, neither is shared until it is chosen.
  const approve = page.getByRole('button', { name: 'Approve' });
  await expect(approve).toBeDisabled();
  await page.getByRole('radio', { name: 'Studio' }).check();
  // It acts as an agent of its own (THR-201), named like the connection unless named here.
  await expect(page.getByLabel('Agent', { exact: true })).toHaveValue('new');
  await expect(
    page.getByText('Shows as “Claude on my laptop” in comments and mentions.'),
  ).toBeVisible();
  await page.getByLabel('New agent’s name').fill('Researcher');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await approve.click();

  const params = await arriveAtCallback(page, arrivals);
  expect(params.get('state')).toBe('opaque state');
  expect(params.get('error')).toBeNull();
  expect(referrers).toEqual([undefined]);
  const issued = await exchange(page.request, connection, params.get('code') ?? '');
  expect(issued.status(), await issued.text()).toBe(200);
  const [grant, ...others] = await connectedApps(page.request, account);
  expect(others).toEqual([]);
  expect(grant?.name).toBe('Claude on my laptop');
  const studio = z
    .object({ workspaces: z.array(z.object({ id: z.string(), name: z.string() })) })
    .parse(await (await page.request.get('/api/mcp-tokens', { headers: account.headers })).json())
    .workspaces.find(({ name }) => name === 'Studio')!;
  const agents = z
    .object({
      agents: z.array(
        z.object({ name: z.string(), connections: z.array(z.object({ name: z.string() })) }),
      ),
    })
    .parse(
      await (
        await page.request.get(`/api/agents?workspaceId=${studio.id}`, { headers: account.headers })
      ).json(),
    ).agents;
  expect(agents).toEqual([{ name: 'Researcher', connections: [{ name: 'Claude on my laptop' }] }]);
  const { access_token } = z.object({ access_token: z.string() }).parse(await issued.json());
  const workspaces = await postMcp(page.request, {
    headers: {
      Authorization: `Bearer ${access_token}`,
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_workspaces', arguments: {} },
    },
  });
  const reply = await workspaces.text();
  expect(reply).toContain('Studio');
  expect(reply).not.toContain('Personal');

  // The consent page is not left behind to go back to, and its request is spent.
  await page.goto(connection.consent);
  await expect(page.getByRole('heading', { name: 'This request is not valid' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
});

test('omits instruction edits from consent on a server with instructions in Settings only', async ({
  page,
}) => {
  await page.route('**/api/compatibility', (route) =>
    route.fulfill({
      json: {
        min: 1,
        max: 1,
        mcpOauth: true,
        workflowInstructions: true,
        agentAccess: true,
        multiAgentTokens: true,
      },
    }),
  );
  await signUp(page);
  const { consent } = await startConnection(page);
  await page.goto(consent);
  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await expect(form(page)).not.toContainText('can also edit instructions');
});

test('denies a request and connects nothing', async ({ page }) => {
  const account = await signUp(page);
  const { consent } = await startConnection(page);
  const { arrivals } = await watchCallback(page);
  await page.goto(consent);
  // The only workspace needs no choosing.
  await expect(page.getByRole('radio', { name: 'Personal' })).toBeChecked({
    timeout: APP_LOAD_TIMEOUT,
  });
  await page.getByRole('button', { name: 'Deny' }).click();
  const params = await arriveAtCallback(page, arrivals);
  expect(params.get('error')).toBe('access_denied');
  expect(params.get('state')).toBe('opaque state');
  expect(params.get('code')).toBeNull();
  expect(await connectedApps(page.request, account)).toEqual([]);
});

test('signing in returns to the request that asked for it', async ({ page }) => {
  const account = await createAccount(page.request);
  await page.context().clearCookies();
  const { consent } = await startConnection(page);
  const { arrivals } = await watchCallback(page);
  // Someone else's session expired here once. The request is still whoever signs in's to decide.
  await page.goto('/login');
  await page.evaluate(() => localStorage.setItem('throw-expired-user', 'someone-else'));
  await page.goto(consent);
  await expect(page).toHaveURL(/\/login\?/);
  expect(new URL(page.url()).searchParams.get('redirect')).toBe(consent);
  await signIn(page, account);
  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(consent);
  await page.getByRole('button', { name: 'Approve' }).click();
  expect((await arriveAtCallback(page, arrivals)).get('code')).toMatch(/^throw_code_/);
  expect(await connectedApps(page.request, account)).toHaveLength(1);
});

test('an ended session signs in again and keeps the request', async ({ page }) => {
  const account = await signUp(page);
  const { consent } = await startConnection(page);
  const signedOut = await page.request.post('/api/auth/sign-out', {
    headers: { ...account.headers, Origin: new URL(page.url()).origin },
    data: {},
  });
  expect(signedOut.ok()).toBeTruthy();
  await page.goto(consent);
  await page.getByRole('button', { name: 'Sign in' }).click({ timeout: APP_LOAD_TIMEOUT });
  await signIn(page, account);
  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
});

test('the chosen account of several decides, and its address never reaches the app', async ({
  page,
}) => {
  const first = await signUp(page);
  const second = await createAccount(page.request);
  await createWorkspace(page.request, second, 'Second studio');
  const { consent } = await startConnection(page);
  const { arrivals } = await watchCallback(page);
  await page.goto(consent);
  const account = page.getByRole('button', { name: /^Signed in as / });
  await account.click({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('link', { name: 'Sign in to another account' }).click();
  await signIn(page, second);

  // Signed in beside the first, and back at the same request under its own number.
  await expect(page).toHaveURL(new RegExp(`/u/2${consent.replace('?', '\\?')}$`), {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('radio', { name: 'Second studio' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });

  await account.click();
  await page.getByRole('button', { name: first.email, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/u/1${consent.replace('?', '\\?')}$`), {
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('radio', { name: 'Personal' })).toBeChecked({
    timeout: APP_LOAD_TIMEOUT,
  });
  await expect(page.getByRole('radio', { name: 'Second studio' })).toHaveCount(0);

  await account.click();
  await page.getByRole('button', { name: second.email, exact: true }).click();
  await page.getByRole('radio', { name: 'Second studio' }).check({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('button', { name: 'Approve' }).click();
  const params = await arriveAtCallback(page, arrivals);
  expect([...params.keys()].sort()).toEqual(['code', 'state']);
  expect(await connectedApps(page.request, first)).toEqual([]);
  expect(await connectedApps(page.request, second)).toHaveLength(1);
});

test('a request that is missing or belongs to another browser cannot be decided', async ({
  page,
}) => {
  await signUp(page);
  for (const path of [
    '/oauth/consent',
    '/oauth/consent?requestId=not-a-request',
    `/oauth/consent?requestId=${randomUUID()}`,
  ]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { name: 'This request is not valid' })).toBeVisible({
      timeout: APP_LOAD_TIMEOUT,
    });
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  }

  const { consent } = await startConnection(page);
  await page.goto(consent);
  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  // A decision made after the request ran out says so rather than leaving.
  await page.context().clearCookies();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByRole('heading', { name: 'This request is not valid' })).toBeVisible();
});

test('lists a connected app with its workspace and revokes it', async ({ page, isMobile }) => {
  const account = await signUp(page);
  const connection = await startConnection(page);
  const { arrivals } = await watchCallback(page);
  await page.goto(connection.consent);
  await page.getByRole('button', { name: 'Approve' }).click({ timeout: APP_LOAD_TIMEOUT });
  const code = (await arriveAtCallback(page, arrivals)).get('code') ?? '';
  const issued = await exchange(page.request, connection, code);
  const { access_token } = z.object({ access_token: z.string() }).parse(await issued.json());

  await page.goto('/settings/general');
  if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
  await page.getByRole('link', { name: 'MCP access' }).click({ timeout: APP_LOAD_TIMEOUT });
  const apps = page.getByRole('region', { name: 'Connected apps' });
  await expect(apps.getByRole('button', { name: 'Revoke Claude' })).toBeVisible();
  await expect(apps.getByText('Claude · unverified · Personal')).toBeVisible();
  await expect(
    apps.getByRole('button', { name: 'Change agents for Claude: Claude' }),
  ).toBeVisible();
  await expect(apps.getByText('No changes yet')).toBeVisible();
  await expect(apps.getByText(/^Signed in until /)).toBeVisible();
  await expect(page.getByText('No MCP tokens')).toBeVisible();

  // A write through the grant is what its row dates.
  const created = await postMcp(page.request, {
    headers: {
      Authorization: `Bearer ${access_token}`,
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'create_project', arguments: { name: 'From Claude', operationId: uuidv7() } },
    },
  });
  expect(created.ok()).toBeTruthy();
  await page.reload();
  await expect(apps.getByText(/^Last change /)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });

  await apps.getByRole('button', { name: 'Revoke Claude' }).click();
  const confirm = page.getByRole('dialog', { name: 'Revoke app access' });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(await connectedApps(page.request, account)).toHaveLength(1);

  await apps.getByRole('button', { name: 'Revoke Claude' }).click();
  await confirm.getByRole('button', { name: 'Revoke access' }).click();
  await expect(confirm).toBeHidden();
  await expect(apps.getByText('No connected apps')).toBeVisible();
  expect(await connectedApps(page.request, account)).toEqual([]);
  const refused = await postMcp(page.request, {
    headers: { Authorization: `Bearer ${access_token}` },
    data: {},
  });
  expect(refused.status()).toBe(401);
});

test('an app approved for every agent names one per call, and changes agents in place (THR-238)', async ({
  page,
  isMobile,
}) => {
  const account = await signUp(page);
  const tokens = z
    .object({ workspaces: z.array(z.object({ id: z.string() })) })
    .parse(await (await page.request.get('/api/mcp-tokens', { headers: account.headers })).json());
  const workspaceId = tokens.workspaces[0]!.id;
  const agentIds = new Map<string, string>();
  for (const name of ['Reviewer', 'Builder']) {
    const made = await page.request.post('/api/agents', {
      headers: account.headers,
      data: { workspaceId, name },
    });
    expect(made.status(), await made.text()).toBe(201);
    agentIds.set(name, z.object({ id: z.string() }).parse(await made.json()).id);
  }
  const connection = await startConnection(page);
  const { arrivals } = await watchCallback(page);
  await page.goto(connection.consent);
  await expect(form(page)).toBeVisible({ timeout: APP_LOAD_TIMEOUT });
  await page.getByRole('button', { name: 'All agents', exact: true }).click();
  await expect(page.getByLabel('Agent', { exact: true })).toHaveCount(0);
  await expect(page.getByLabel('Default agent')).toHaveValue('');
  await expect(page.getByText(/Use separate tokens for strict isolation/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await page.getByRole('button', { name: 'Approve' }).click();
  const code = (await arriveAtCallback(page, arrivals)).get('code') ?? '';
  const issued = await exchange(page.request, connection, code);
  const { access_token } = z.object({ access_token: z.string() }).parse(await issued.json());
  const listAgents = () =>
    postMcp(page.request, {
      headers: {
        Authorization: `Bearer ${access_token}`,
        Accept: 'application/json, text/event-stream',
      },
      data: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_agents', arguments: {} },
      },
    });
  const roster = await (await listAgents()).text();
  expect(roster).toContain('Reviewer');
  expect(roster).toContain('Builder');

  await page.goto('/settings/general');
  if (isMobile) await page.getByRole('button', { name: 'Settings page: General' }).click();
  await page.getByRole('link', { name: 'MCP access' }).click({ timeout: APP_LOAD_TIMEOUT });
  const apps = page.getByRole('region', { name: 'Connected apps' });
  const badge = apps.getByRole('button', { name: /^Change agents for Claude: / });
  await expect(badge).toHaveAccessibleName(
    'Change agents for Claude: All agents · asAgent required',
  );

  // Pinned to one agent again without signing in anew: its token keeps working, as that agent.
  await badge.click();
  const change = page.getByRole('dialog', { name: 'Agents for Claude' });
  await change.getByRole('button', { name: 'One agent', exact: true }).click();
  await change.getByLabel('Agent', { exact: true }).selectOption({ label: 'Reviewer' });
  await change.getByRole('button', { name: 'Save' }).click();
  await expect(change).toBeHidden();
  await expect(badge).toHaveAccessibleName('Change agents for Claude: Reviewer');
  const grants = z
    .object({
      agentGrants: z.array(
        z.object({
          agentScope: z.string(),
          agentId: z.string().nullable(),
          allowedAgentIds: z.array(z.string()),
        }),
      ),
    })
    .parse(
      await (await page.request.get('/api/mcp-oauth/grants', { headers: account.headers })).json(),
    );
  expect(grants.agentGrants).toEqual([
    { agentScope: 'pinned', agentId: agentIds.get('Reviewer'), allowedAgentIds: [] },
  ]);
  const pinned = await postMcp(page.request, {
    headers: {
      Authorization: `Bearer ${access_token}`,
      Accept: 'application/json, text/event-stream',
    },
    data: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'list_workspaces', arguments: {} },
    },
  });
  expect(pinned.status()).toBe(200);
  expect(await pinned.text()).not.toContain('"isError":true');
});

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '../packages/shared/src';
import { type APIRequestContext, type APIResponse, expect, type Page, test } from './fixtures';

/** Headers that make a faked answer the server's own, which a device drops a change over (ADR 0003). */
export const OWN_ANSWER = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };

// Signing in reloads the page to open that user's local database. The dev server sends the
// app unbundled, so on a busy machine that load far outlasts the default five seconds.
export const APP_LOAD_TIMEOUT = 30_000;

const signUpResponse = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
});

const origin = () => new URL(test.info().project.use.baseURL ?? '').origin;
const freshEmail = () => `e2e-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;

/**
 * The bearer token of the session a sign-in or sign-up response opened. The `token` in its
 * body is the bare session token, which the API does not take: only this signed one.
 */
export function bearerToken(response: APIResponse) {
  const token = response.headers()['set-auth-token'];
  expect(token).toBeTruthy();
  return token as string;
}

/** Makes an account through the API and returns what a request as that user needs. */
export async function createAccount(request: APIRequestContext) {
  const email = freshEmail();
  const response = await request.post('/api/auth/sign-up/email', {
    headers: { Origin: origin() },
    data: { email, name: '', password: 'password123' },
  });
  expect(response.ok()).toBeTruthy();
  const { user } = signUpResponse.parse(await response.json());
  const token = bearerToken(response);
  return { email, user, token, headers: { Authorization: `Bearer ${token}` } };
}

/**
 * Signs up a fresh user without opening the app, for a setup that adds data through the API and
 * then opens the page its test needs. The session is stored as the app stores one.
 */
export async function signUpUnopened(page: Page) {
  const account = await createAccount(page.request);
  const context = page.context();
  await context.setStorageState({
    // The form's request leaves the session cookie in the browser too.
    cookies: await context.cookies(),
    origins: [
      {
        origin: origin(),
        localStorage: [
          { name: 'throw-auth-token', value: account.token },
          { name: 'throw-user', value: JSON.stringify(account.user) },
        ],
      },
    ],
  });
  return account;
}

/**
 * Signs up a fresh user, so each test starts with only the workspace every account gets.
 * The account is made through the API, which takes one page load where the form takes two.
 * `auth.spec.ts` covers the form.
 */
export async function signUp(page: Page) {
  const account = await signUpUnopened(page);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Personal' })).toBeVisible({
    timeout: APP_LOAD_TIMEOUT,
  });
  return account;
}

const shapeMessages = z.array(
  z.object({
    key: z.string().optional(),
    value: z.record(z.string(), z.unknown()).optional(),
    headers: z
      .object({
        operation: z.string().optional(),
        event: z.string().optional(),
        tags: z.array(z.string()).optional(),
        patterns: z.array(z.object({ pos: z.number(), value: z.string() })).optional(),
      })
      .loose(),
  }),
);

/**
 * Waits for the app's own stream before a test takes already-synced data offline: the named
 * row has reached the device's database, which only synced rows do. Reading response bodies
 * instead missed rows when Chromium dropped a body it had already handed to the page.
 */
export async function waitForShapeRow(page: Page, shape: 'projects' | 'statuses', name: string) {
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ shape, name }) => {
            const { projectsCollection, statusesCollection } = await import(
              /* @vite-ignore */ '/src/lib/collections.ts'
            );
            const collection = shape === 'projects' ? projectsCollection : statusesCollection;
            const ids = [...collection.values()]
              .filter((row: { name: string }) => row.name === name)
              .map((row: { id: string }) => row.id);
            if (ids.length === 0) return false;
            const rows: Array<{ key: string | number }> =
              await collection.config.persistence.adapter.scanRows(shape);
            return ids.some((id) => rows.some((row) => row.key === id));
          },
          { shape, name },
        ),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

/** Rows can paint before a shape reaches its checkpoint; finish initial sync before going offline. */
export async function waitForDeviceSync(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { workspacesCollection, projectsCollection, statusesCollection, tasksCollection } =
            await import(/* @vite-ignore */ '/src/lib/collections.ts');
          return (
            workspacesCollection.isReady() &&
            projectsCollection.isReady() &&
            statusesCollection.isReady() &&
            tasksCollection.isReady()
          );
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

const COMMENTS_SYNC_TIMEOUT = 60_000;

/**
 * Waits for the device's comments stream to catch up, so a comment made from here on arrives
 * within a poll. It opens last of a load's streams: it waits its turn at the device's SQLite,
 * which development's one-second polls (ADR 0007) can keep busy for half a minute on a slow
 * host. The board, the task and its history all show before then. The wait has its own time,
 * so it leaves the test's for the test, and carries on through a reload, such as the one that
 * recovers a dropped load (`fixtures.ts`).
 */
export async function waitForCommentsSync(page: Page) {
  test.setTimeout(test.info().timeout + COMMENTS_SYNC_TIMEOUT);
  await expect(async () => {
    const ready = await page.evaluate(async () => {
      const { commentsCollection } = await import(/* @vite-ignore */ '/src/lib/collections.ts');
      return commentsCollection.isReady();
    });
    expect(ready).toBe(true);
  }).toPass({ timeout: COMMENTS_SYNC_TIMEOUT });
}

/** Rendering a streamed row precedes its SQLite commit. Cache the fixture before going offline. */
export async function waitForCachedProject(page: Page, projectId: string, statusIds: string[]) {
  await expect
    .poll(
      () =>
        page.evaluate(
          async ({ projectId, statusIds }) => {
            const { projectsCollection, statusesCollection, workspacesCollection } = await import(
              /* @vite-ignore */ '/src/lib/collections.ts'
            );
            const project = projectsCollection.get(projectId) as
              | { workspaceId: string }
              | undefined;
            if (!project || !projectsCollection.isReady() || !statusesCollection.isReady())
              return false;
            const [projects, statuses, workspaces]: Array<Array<{ key: string | number }>> =
              await Promise.all([
                projectsCollection.config.persistence.adapter.scanRows('projects'),
                statusesCollection.config.persistence.adapter.scanRows('statuses'),
                workspacesCollection.config.persistence.adapter.scanRows('workspaces'),
              ]);
            return (
              projects!.some((row) => row.key === projectId) &&
              workspaces!.some((row) => row.key === project.workspaceId) &&
              statusIds.every((id) => statuses!.some((row) => row.key === id))
            );
          },
          { projectId, statusIds },
        ),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

/**
 * Waits until every pending write is in the device's outbox. A reload needs no wait: it must keep a
 * change that is on the screen (`tasks-offline.spec.ts`). This is for tests that read the outbox, or
 * whose tab may still be taking it over.
 */
export async function waitForQueuedWrites(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const { getPendingWriteIds } = await import(/* @vite-ignore */ '/src/lib/syncStatus.ts');
          const pending: string[] = getPendingWriteIds();
          const stored = new Set<string>();
          for (const { name } of await indexedDB.databases()) {
            if (!name?.startsWith('throw-outbox-')) continue;
            const outbox = await new Promise<IDBDatabase>((resolve, reject) => {
              const request = indexedDB.open(name);
              request.onsuccess = () => resolve(request.result);
              request.onerror = () => reject(request.error);
            });
            try {
              const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
                const request = outbox
                  .transaction('transactions')
                  .objectStore('transactions')
                  .getAllKeys();
                request.onsuccess = () => resolve(request.result);
                request.onerror = () => reject(request.error);
              });
              for (const key of keys) stored.add(String(key));
            } finally {
              outbox.close();
            }
          }
          return pending.every((id) => stored.has(`tx:${id}`));
        }),
      { timeout: APP_LOAD_TIMEOUT },
    )
    .toBe(true);
}

/**
 * The rows a shape holds for the signed-in user now, read through the server's proxy. The
 * first response is the shape as it was when Electric first built it, so this follows its
 * log to the end. A row that leaves with its workspace's membership, such as a deleted
 * workspace, goes in a `move-out` naming the tags of the rows that leave rather than a delete.
 */
export async function shapeRows(
  request: APIRequestContext,
  shape: string,
  headers: Record<string, string>,
) {
  const rows = new Map<string, Record<string, unknown>>();
  const tags = new Map<string, string[]>();
  let offset = '-1';
  let handle: string | undefined;
  for (let reads = 0; reads < 50; reads++) {
    const query = new URLSearchParams({ offset, ...(handle ? { handle } : {}) });
    const response = await request.get(`/api/shapes/${shape}?${query}`, { headers });
    expect(response.ok(), `GET /api/shapes/${shape} answered ${response.status()}`).toBeTruthy();
    for (const { key, value, headers: message } of shapeMessages.parse(await response.json())) {
      if (message.event === 'move-out')
        for (const [row, held] of tags)
          if (
            message.patterns?.some(({ pos, value }) =>
              held.some((tag) => tag.split('/')[pos] === value),
            )
          ) {
            rows.delete(row);
            tags.delete(row);
          }
      if (!key) continue;
      if (message.tags) tags.set(key, message.tags);
      if (message.operation === 'delete') rows.delete(key);
      else rows.set(key, { ...rows.get(key), ...value });
    }
    handle = response.headers()['electric-handle'];
    offset = response.headers()['electric-offset'] ?? offset;
    if ('electric-up-to-date' in response.headers()) return [...rows.values()];
  }
  throw new Error(`The ${shape} shape never caught up`);
}

/**
 * An item in the phone's project switcher, the drawer page the title opens (ADR 0009).
 * Workspaces and their actions are in its Workspaces view, which `workspace` opens first.
 */
export async function switcherItem(page: Page, name: string, { workspace = false } = {}) {
  if (!workspace)
    return page
      .getByRole('dialog', { name: 'Projects' })
      .getByRole('button', { name, exact: true });
  await page
    .getByRole('dialog', { name: 'Projects' })
    .getByRole('button', { name: /^Workspace: / })
    .click();
  return page
    .getByRole('dialog', { name: 'Workspaces' })
    .getByRole('button', { name, exact: true });
}

/** Throw's MCP endpoint on the stack under test. */
export const mcpEndpoint = () => new URL('/api/mcp', test.info().project.use.baseURL);

// Every test account shares the runner's IP, which the MCP endpoint limits per address before
// it reads the credential (`apps/server/src/mcp/http.ts`). Parallel specs can spend that
// window, so MCP requests wait out a 429 as a client would, within a bounded budget.
const MCP_RATE_LIMIT_RETRIES = 5;
const MAX_RETRY_AFTER_SECONDS = 60;

function rateLimitWait(status: number, retryAfter: string | null | undefined) {
  if (status !== 429) return null;
  const seconds = Number(retryAfter);
  return seconds > 0 && seconds <= MAX_RETRY_AFTER_SECONDS ? seconds * 1000 : null;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends an MCP request with `send`, again while the server answers 429 with a usable
 * `Retry-After`. `send` builds the request each time, so a streamed body can be sent again.
 */
export async function retryMcpRateLimit(send: () => Promise<Response>) {
  for (let attempt = 0; ; attempt++) {
    const response = await send();
    const wait = rateLimitWait(response.status, response.headers.get('Retry-After'));
    if (wait === null || attempt === MCP_RATE_LIMIT_RETRIES) return response;
    await response.body?.cancel();
    await pause(wait);
  }
}

/** `fetch` for MCP requests, waiting out the shared IP's rate limit. */
export const mcpFetch = (url: string | URL, init?: RequestInit) =>
  retryMcpRateLimit(() => fetch(url, init));

/** POSTs to the MCP endpoint through Playwright's `request`, waiting out its rate limit. */
export async function postMcp(
  request: APIRequestContext,
  options: NonNullable<Parameters<APIRequestContext['post']>[1]>,
) {
  for (let attempt = 0; ; attempt++) {
    const response = await request.post('/api/mcp', options);
    const wait = rateLimitWait(response.status(), response.headers()['retry-after']);
    if (wait === null || attempt === MCP_RATE_LIMIT_RETRIES) return response;
    await response.dispose();
    await pause(wait);
  }
}

/** An MCP client connected with `token`, whose requests wait out the rate limit. */
export async function connectMcp(token: string, name: string) {
  const client = new Client({ name, version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(mcpEndpoint(), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: mcpFetch,
    }),
  );
  return client;
}

/**
 * Has a tab of its own begin to sign the account out in every tab, and get no further. Closing the
 * tab calls that off, as for one that a user closes meanwhile.
 */
export async function beginSignOut(page: Page, userId: string) {
  const tab = await page.context().newPage();
  await tab.goto('/api/health');
  await tab.evaluate(async (userId) => {
    const mark = `throw-account-removed:${userId}`;
    await new Promise<void>((resolve) => {
      void navigator.locks.request(`${mark}:running`, () => {
        resolve();
        return new Promise(() => {});
      });
    });
    localStorage.setItem(mark, 'true');
  }, userId);
  await page.waitForFunction(
    (userId) => localStorage.getItem(`throw-account-removed:${userId}`) === 'true',
    userId,
  );
  return { callOff: () => tab.close() };
}

/**
 * Keeps the app from saving task rows on this device, as a slow disk does, until released: another
 * page holds the lock each save takes (`saveInOrder` in `lib/localStore.ts`). A page that starts
 * meanwhile does not get to read them either, as reading how far they go takes the same lock.
 */
export async function holdTaskSaves(page: Page) {
  const holder = await page.context().newPage();
  await holder.route('**/holder', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }),
  );
  const userId = await page.evaluate(async () => {
    const { getSignedInUser } = await import(/* @vite-ignore */ '/src/lib/auth.ts');
    return getSignedInUser().id as string;
  });
  await holder.goto(new URL('/holder', page.url()).href);
  await holder.evaluate(
    (name) =>
      new Promise<void>((held) => {
        void navigator.locks.request(name, () => {
          held();
          return new Promise(() => {});
        });
      }),
    `throw-${userId}:tasks:save`,
  );
  // Closing the page lets go of the lock.
  return () => holder.close();
}

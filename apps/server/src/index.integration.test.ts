import { spawn } from 'node:child_process';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_PROTOCOL_HEADER, mentionLink, STARTER_STATUSES } from '@throw/shared';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

const base = process.env.THROW_TEST_POSTGRES;
const packageDir = join(import.meta.dirname, '..');
const PUSH_HOST = 'https://fcm.googleapis.com';

/** What the production image runs, from the sources. Without its `exec`, the shell gets the signal. */
async function startCommand() {
  const dockerfile = await readFile(join(packageDir, '../../Dockerfile'), 'utf8');
  const command = JSON.parse(dockerfile.match(/^CMD (\[.*index\.mjs.*\])$/m)?.[1] ?? '[]');
  return z
    .tuple([z.string()], z.string())
    .parse(command)
    .map((part) => part.replaceAll(/node dist\/(\S+)\.mjs/g, 'node --import tsx src/$1.ts'));
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function freePort() {
  const probe = createServer();
  const port = await listen(probe);
  probe.close();
  await once(probe, 'close');
  return port;
}

type Account = { id: string; token: string };

// `production-smoke` stops the image itself, with an app that waits for changes and a silent
// connection. Here is what is under way in the server at that moment.
describe.skipIf(!base)('stopping the server as Docker does', () => {
  const name = `throw_stop_${randomUUID().replaceAll('-', '')}`;
  /** Pushes by the user they are for. The push service answers the first one when told to. */
  const pushes: string[] = [];
  let answerFirst = () => {};
  const pushService = createServer((request, response: ServerResponse) => {
    pushes.push(request.url?.slice(1) ?? '');
    request.resume();
    const answer = () => response.writeHead(201).end();
    if (pushes.length === 1) answerFirst = answer;
    else answer();
  });
  const servers: ReturnType<typeof spawn>[] = [];
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let data: string;
  let origin: string;
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    control = postgres(base!, { max: 1, onnotice: () => {} });
    await control`CREATE DATABASE ${control(name)}`;
    const url = new URL(base!);
    url.pathname = name;
    sql = postgres(url.href, { max: 3, onnotice: () => {} });
    data = await mkdtemp(join(tmpdir(), 'throw-stop-'));
    const port = await freePort();
    origin = `http://localhost:${port}`;
    // The server sends to browsers' own push services only.
    const redirected = `http://127.0.0.1:${await listen(pushService)}`;
    const preload = `const real = globalThis.fetch;
      globalThis.fetch = (url, init) =>
        real(typeof url === 'string' ? url.replace('${PUSH_HOST}', '${redirected}') : url, init);`;
    env = {
      ...process.env,
      NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: url.href,
      BETTER_AUTH_URL: origin,
      REGISTRATION: 'open',
      BACKUPS_DIR: join(data, 'backups'),
      ATTACHMENTS_DIR: join(data, 'attachments'),
      UPDATE_BACKUPS: 'false',
      LINK_PREVIEWS: 'false',
      WEBHOOK_ALLOW_LOOPBACK_HTTP: 'false',
      LINK_PREVIEW_ALLOW_LOOPBACK: 'false',
      WEB_DIST_DIR: '',
    };
  });

  afterAll(async () => {
    for (const server of servers)
      try {
        process.kill(-server.pid!, 'SIGKILL');
      } catch {
        // All of it has ended.
      }
    pushService.closeAllConnections();
    pushService.close();
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(name)} WITH (FORCE)`;
      await control.end();
    }
    if (data) await rm(data, { recursive: true, force: true });
  });

  const answers = () =>
    fetch(`${origin}/api/health`).then(
      (response) => response.ok,
      () => false,
    );

  async function start() {
    const [shell, ...args] = await startCommand();
    const server = spawn(shell!, args, {
      cwd: packageDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // A group of its own, so that nothing is left behind when only the shell stopped.
      detached: true,
    });
    servers.push(server);
    let output = '';
    for (const stream of [server.stdout, server.stderr])
      stream.on('data', (chunk: Buffer) => {
        output += chunk;
      });
    const exited = once(server, 'exit');
    await expect.poll(answers, { timeout: 40_000 }).toBe(true);
    return { server, exited, output: () => output };
  }

  function send(path: string, body: unknown, as?: Account) {
    return fetch(`${origin}/api/${path}`, {
      method: 'POST',
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: origin,
        ...(as && { Authorization: `Bearer ${as.token}` }),
      },
      body: JSON.stringify(body),
    });
  }

  async function account(as: string): Promise<Account> {
    const response = await send('auth/sign-up/email', {
      email: `${as}@example.com`,
      name: as,
      password: 'password123',
    });
    expect(response.status).toBe(200);
    const { user } = z.object({ user: z.object({ id: z.string() }) }).parse(await response.json());
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    await sql`INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
      VALUES (${user.id}, ${`${PUSH_HOST}/${as}`}, ${browser.getPublicKey().toString('base64url')},
        ${randomBytes(16).toString('base64url')})`;
    return { id: user.id, token: response.headers.get('set-auth-token')! };
  }

  it('finishes what it has begun, begins nothing more, and does the rest at the next start', async () => {
    const { server, exited, output } = await start();
    // Or the server closes an idle connection just as a proxy sends a request on it. Caddy keeps one
    // for 120 seconds.
    const kept = (await fetch(`${origin}/api/health`)).headers.get('keep-alive');
    expect(Number(kept?.match(/^timeout=(\d+)/)?.[1])).toBeGreaterThan(120);
    const owner = await account('owner');
    const member = await account('member');
    const [{ workspaceId } = { workspaceId: '' }] = await sql<{ workspaceId: string }[]>`
      SELECT workspace_id AS "workspaceId" FROM workspace_members WHERE user_id = ${owner.id}`;
    await sql`INSERT INTO workspace_members (workspace_id, user_id, role)
      VALUES (${workspaceId}, ${member.id}, 'member')`;
    await sql`INSERT INTO notification_settings (user_id, push_mode) VALUES (${owner.id}, 'all')`;
    const projectId = randomUUID();
    const made = await send(
      'projects',
      {
        id: projectId,
        workspaceId,
        key: 'STOP',
        name: 'Stop',
        icon: null,
        color: 'teal',
        position: 'a0',
        statuses: STARTER_STATUSES.map((status) => ({
          ...status,
          id: randomUUID(),
          position: 'a0',
          isDefault: true,
        })),
      },
      owner,
    );
    expect(made.status, await made.text()).toBe(201);
    const tasks = [randomUUID(), randomUUID()] as const;
    for (const id of tasks) {
      const task = { id, projectId, title: 'Call', parentId: null, position: 'a0' };
      const added = await send(
        'tasks',
        { ...task, description: null, descriptionVersion: null },
        owner,
      );
      expect(added.status, await added.text()).toBe(201);
    }

    // A webhook that is turned off is claimed like any other, and then sends nothing.
    const webhookId = randomUUID();
    const deliveryId = randomUUID();
    await sql`INSERT INTO webhooks (id, user_id, workspace_id, name, url, encrypted_secret, enabled)
      VALUES (${webhookId}, ${owner.id}, ${workspaceId}, 'Off', 'https://example.com', '-', false)`;
    await sql`INSERT INTO webhook_deliveries (id, webhook_id, event, payload, next_attempt_at)
      VALUES (${deliveryId}, ${webhookId}, 'ping', '{}', now() + interval '1 day')`;
    const delivery = async () =>
      (await sql`SELECT attempts, status FROM webhook_deliveries WHERE id = ${deliveryId}`)[0];

    // Both came due, one after the other. The push service takes its time over the first.
    for (const [index, taskId] of tasks.entries()) {
      const at = new Date(Date.now() - (tasks.length - index) * 60_000);
      const wallClock = at.toISOString().slice(0, 16);
      await sql`INSERT INTO reminders
        (user_id, task_id, workspace_id, starts_at, next_at, time_zone, fire_at)
        VALUES (${member.id}, ${taskId}, ${workspaceId}, ${wallClock}, ${wallClock}, 'UTC', ${at})`;
    }
    const waiting = async () =>
      (await sql`SELECT task_id FROM reminders WHERE fire_at IS NOT NULL`).map(
        (row) => row.task_id,
      );
    await expect.poll(() => pushes, { timeout: 15_000 }).toEqual(['member']);

    let write: Promise<Response> | undefined;
    let stopping = 0;
    await sql.begin(async (tx) => {
      await tx`LOCK TABLE comments IN ACCESS EXCLUSIVE MODE`;
      const mention = mentionLink({ kind: 'person', id: owner.id, name: 'owner' });
      write = send(
        'comments',
        { id: randomUUID(), taskId: tasks[0], body: [{ type: 'paragraph', content: [mention] }] },
        member,
      );
      write.catch(() => {});
      const held = async () =>
        (
          await control`SELECT FROM pg_stat_activity
            WHERE datname = ${name} AND wait_event_type = 'Lock'`
        ).length;
      await expect.poll(held, { timeout: 10_000 }).toBeGreaterThan(0);
      stopping = Date.now();
      server.kill('SIGTERM');
      await expect.poll(answers).toBe(false);
      // The write is still under way, so all of this comes within the 2 seconds it may take.
      answerFirst();
      await sql`UPDATE webhook_deliveries SET next_attempt_at = now() WHERE id = ${deliveryId}`;
      await sql`SELECT pg_notify('throw_webhooks', '')`;
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const answer = await write!;
    expect(answer.status, await answer.text()).toBe(201);
    expect(await exited, output()).toEqual([0, null]);
    expect(Date.now() - stopping).toBeLessThan(8000);

    // The last write's notification is sent, and what can wait for the next start does.
    expect(pushes).toEqual(['member', 'owner']);
    expect(await waiting()).toEqual([tasks[1]]);
    expect(await delivery()).toEqual({ attempts: 0, status: 'pending' });
    // Or a proxy sends another request on the connection.
    expect(answer.headers.get('connection')).toBe('close');

    const next = await start();
    await expect.poll(() => pushes, { timeout: 5000 }).toEqual(['member', 'owner', 'member']);
    await expect.poll(delivery, { timeout: 5000 }).toEqual({ attempts: 1, status: 'failed' });
    expect(await waiting()).toEqual([]);
    next.server.kill('SIGTERM');
    expect(await next.exited, next.output()).toEqual([0, null]);
  }, 120_000);
});

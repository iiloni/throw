import { randomUUID } from 'node:crypto';
import { API_PROTOCOL_HEADER, STARTER_STATUSES, SUPPORTED_API_PROTOCOLS } from '@throw/shared';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AppType } from '../app';
import { migrationsFolder } from '../db/migrations';

const base = process.env.THROW_TEST_POSTGRES;

/** What a device goes by to drop a queued change: the mark and an `error` (`isRefusal` in its api.ts). */
async function expectRefusal(response: Response, status: number) {
  const body = await response.text();
  expect(response.status, body).toBe(status);
  expect(response.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
  z.object({ error: z.union([z.string().min(1), z.looseObject({})]) }).parse(JSON.parse(body));
}

const id = randomUUID();
const other = randomUUID();
const row = { id, position: 'a0', name: 'Nobody’s' };
const statuses = STARTER_STATUSES.map((status) => ({
  ...status,
  id: randomUUID(),
  position: 'a0',
  isDefault: true,
}));
/** Every request the outbox sends (`send` in the web app's collections.ts), to rows nobody has. */
const requests: [method: string, path: string, body?: object][] = [
  ['PATCH', `workspaces/${id}`, { name: 'Nobody’s' }],
  [
    'POST',
    'projects',
    { ...row, workspaceId: other, key: 'NO', color: 'teal', icon: null, statuses },
  ],
  ['PATCH', `projects/${id}`, { name: 'Nobody’s' }],
  ['POST', 'statuses', { ...row, projectId: other, category: 'active', isDefault: false }],
  ['PATCH', `statuses/${id}`, { name: 'Nobody’s' }],
  [
    'POST',
    'tags',
    { id, name: 'Nobody’s', projectId: other, parentId: null, color: null, icon: 'tag' },
  ],
  ['PATCH', `tags/${id}`, { name: 'Nobody’s' }],
  [
    'POST',
    'tasks',
    {
      id,
      projectId: other,
      title: 'Nobody’s',
      parentId: null,
      position: 'a0',
      description: null,
      descriptionVersion: null,
    },
  ],
  [
    'PATCH',
    `tasks/${id}`,
    { changeId: other, changes: { title: { before: 'Mine', after: 'Yours' } } },
  ],
  ['POST', 'task-relations', { id, sourceTaskId: other, targetTaskId: id, kind: 'relates_to' }],
  [
    'POST',
    'comments',
    { id, taskId: other, body: [{ id: 'a', type: 'paragraph', content: [], children: [] }] },
  ],
  [
    'PATCH',
    `comments/${id}`,
    { body: [{ id: 'a', type: 'paragraph', content: [], children: [] }] },
  ],
  ['POST', 'comment-reactions', { id, commentId: other, emoji: '👍' }],
  [
    'PUT',
    `reminders/${id}`,
    {
      kind: 'time',
      startsAt: '2027-01-01T08:00',
      timeZone: null,
      recurrence: null,
      snoozedUntil: null,
    },
  ],
  ['POST', 'notifications/read', { workspaceId: other, before: '2026-01-01T00:00:00.000Z' }],
  // Not sent by the app yet (ADR 0025).
  ['POST', 'attachments', { id, taskId: other, name: 'a.png', mimeType: 'image/png', size: 1 }],
  ['PATCH', `attachments/${id}`, { name: 'Nobody’s' }],
];

describe.skipIf(!base)('refusals of queued changes against Postgres', () => {
  const database = `throw_write_refusals_${randomUUID().replaceAll('-', '')}`;
  let control: postgres.Sql;
  let sql: postgres.Sql;
  let app: AppType;
  let token = '';
  let limit = 0;

  const request = (method: string, path: string, body?: string) =>
    app.request(`http://localhost:3000/api/${path}`, {
      method,
      headers: {
        [API_PROTOCOL_HEADER]: '1',
        'Content-Type': 'application/json',
        Origin: 'http://localhost:3000',
        Authorization: `Bearer ${token}`,
      },
      body,
    });

  beforeAll(async () => {
    control = postgres(base!);
    await control`CREATE DATABASE ${control(database)}`;
    const url = new URL(base!);
    url.pathname = database;
    vi.stubEnv('DATABASE_URL', url.href);
    vi.stubEnv('REGISTRATION', 'open');
    const client = await import('../db/client');
    sql = client.sql;
    await migrate(client.db, { migrationsFolder });
    const { createApp, MAX_JSON_BODY_BYTES } = await import('../app');
    limit = MAX_JSON_BODY_BYTES;
    app = createApp();
    const response = await request(
      'POST',
      'auth/sign-up/email',
      JSON.stringify({
        email: `${randomUUID()}@example.com`,
        name: 'Owner',
        password: 'password123',
      }),
    );
    expect(response.status).toBe(200);
    token = response.headers.get('set-auth-token')!;
  });
  afterAll(async () => {
    await sql?.end();
    if (control) {
      await control`DROP DATABASE IF EXISTS ${control(database)}`;
      await control.end();
    }
    vi.unstubAllEnvs();
  });

  // They take no JSON, so nothing about them is malformed but the id.
  const others: typeof requests = [
    ['PUT', `attachments/${id}/content`],
    ['POST', `attachments/${id}/restore`],
  ];

  it.each([...requests, ...others])(
    'says why to %s %s for rows out of reach',
    async (method, path, body) => {
      await expectRefusal(await request(method, path, JSON.stringify(body)), 404);
    },
  );

  it.each([...requests, ['POST', 'workspaces'], ['POST', 'comment-reads']] as typeof requests)(
    'says why to a malformed %s %s',
    async (method, path) => {
      await expectRefusal(await request(method, path, '{"nonsense":1}'), 400);
    },
  );

  it.each([
    'PATCH tasks',
    'PATCH comments',
    'PATCH attachments',
    'DELETE workspaces',
    'DELETE projects',
    'DELETE statuses',
    'DELETE tags',
    'DELETE tasks',
    'DELETE task-relations',
    'DELETE comments',
    'DELETE comment-reactions',
    'DELETE reminders',
    'DELETE attachments',
    'PUT attachments content',
    'POST attachments restore',
  ])('says why to %s without a valid id', async (route) => {
    const [method = '', path, action] = route.split(' ');
    const body = method === 'DELETE' ? undefined : '{}';
    const target = [path, 'nonsense', ...(action ? [action] : [])].join('/');
    await expectRefusal(await request(method, target, body), 400);
  });

  it('says why to one that is too large', async () => {
    const body = JSON.stringify({ name: 'x'.repeat(limit) });
    await expectRefusal(await request('PATCH', `projects/${id}`, body), 413);
  });

  it('gives no reason for a route it does not have, so a change waits for the update', async () => {
    const response = await request('POST', 'not-yet', '{}');
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('404 Not Found');
  });

  it('gives no reason for a body that was cut off on the way, which says nothing of the change', async () => {
    const response = await request('PATCH', `projects/${id}`, '{"name":"Nob');
    expect(response.status).toBe(400);
    expect(await response.text()).toBe('Malformed JSON in request body');
  });
});

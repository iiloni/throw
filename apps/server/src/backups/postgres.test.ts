import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { getTableName } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  agentChanges,
  githubConnections,
  githubDeliveries,
  mcpStructureOperations,
  mcpTokenAgents,
  mcpTokens,
  oauthClients,
  oauthRequests,
  oauthTickets,
  projectGithubConnections,
  projectGithubSettings,
  session,
  webhookDeliveries,
  webhookQuietModes,
  webhooks,
} from '../db/schema';
import { SHAPES } from '../routes/shapes';
import { CREDENTIAL_TABLES, hasThrowData } from './postgres';

// Tables that hold credentials, or state that only means anything beside them (ADR 0011).
const serverOnly = [
  session,
  mcpTokens,
  mcpTokenAgents,
  oauthClients,
  oauthRequests,
  oauthTickets,
  mcpStructureOperations,
  webhooks,
  webhookDeliveries,
  webhookQuietModes,
  agentChanges,
  githubConnections,
  githubDeliveries,
  projectGithubConnections,
  projectGithubSettings,
].map((table) => getTableName(table));

describe('credential tables', () => {
  it('are left out of backups and cleared by a restore', () => {
    expect([...CREDENTIAL_TABLES].sort()).toEqual([...serverOnly].sort());
  });

  it('are never synced', () => {
    const synced = Object.values(SHAPES).map(({ table }) => table);
    for (const table of serverOnly) expect(synced).not.toContain(table);
  });
});

it('backs up task GitHub links and exposes only their public metadata to workspace members', () => {
  const shape = SHAPES['task-github-links']!;
  expect(CREDENTIAL_TABLES).not.toContain(shape.table);
  expect(shape.where).toBe(SHAPES['task-relations']!.where);
  expect(shape.columns).toEqual([
    'id',
    'workspace_id',
    'project_id',
    'task_id',
    'repo',
    'kind',
    'number',
    'url',
    'title',
    'state',
    'review_decision',
    'checks_summary',
    'branch',
    'merge_commit_sha',
    'merged_at',
    'created_at',
    'updated_at',
  ]);
});

it.each(['github-releases', 'task-github-releases'])(
  'retains %s across backup and restore and scopes sync to workspace members',
  (name) => {
    const shape = SHAPES[name]!;
    expect(CREDENTIAL_TABLES).not.toContain(shape.table);
    expect(shape.where).toEqual(SHAPES['task-github-links']!.where);
  },
);

it('backs up invite hashes and claim history without syncing them', () => {
  expect(CREDENTIAL_TABLES).not.toContain('invites');
  expect(Object.values(SHAPES).map((shape) => shape.table)).not.toContain('invites');
});

it('backs up comment reactions and syncs them to members without the token id', () => {
  const shape = SHAPES['comment-reactions']!;
  expect(CREDENTIAL_TABLES).not.toContain(shape.table);
  expect(shape.where).toBe(SHAPES.comments!.where);
  expect(shape.columns).not.toContain('via_token_id');
  expect(shape.columns).toContain('via_token_name');
  expect(shape.columns).toContain('via_agent_id');
});

it('backs up project icons and syncs them to members through an explicit column list', () => {
  const shape = SHAPES['project-icons']!;
  expect(CREDENTIAL_TABLES).not.toContain(shape.table);
  expect(shape.table).toBe('project_icons');
  expect(shape.where).toBe(SHAPES.projects!.where);
  expect(shape.columns).toEqual(['project_id', 'workspace_id', 'hash', 'content_type', 'data']);
});

it('retains personal schedules and their delivery credentials across restore', () => {
  for (const table of ['reminders', 'reminder_settings', 'push_keys', 'push_subscriptions'])
    expect(CREDENTIAL_TABLES).not.toContain(table);
  const synced = Object.values(SHAPES).map((shape) => shape.table);
  for (const table of ['reminder_settings', 'push_keys', 'push_subscriptions'])
    expect(synced).not.toContain(table);
  expect(SHAPES.reminders!.where).toBe('user_id = $1');
  expect(SHAPES.reminders!.columns).not.toContain('fire_at');
});

it('backs up comment read state and syncs each reader only their own', () => {
  const shape = SHAPES['comment-reads']!;
  expect(shape.table).toBe('task_comment_reads');
  expect(CREDENTIAL_TABLES).not.toContain(shape.table);
  expect(shape.where).toBe('user_id = $1');
  expect(shape.columns).toEqual(['user_id', 'task_id', 'workspace_id', 'read_at']);
});

it('retains notifications, settings and mutes and syncs only personal notification rows', () => {
  const synced = Object.values(SHAPES).map(({ table }) => table);
  for (const table of ['notification_settings', 'notification_muted_projects']) {
    expect(CREDENTIAL_TABLES).not.toContain(table);
    expect(synced).not.toContain(table);
  }
  const shape = SHAPES.notifications!;
  expect(CREDENTIAL_TABLES).not.toContain(shape.table);
  expect(shape.table).toBe('task_notifications');
  expect(shape.where).toBe('user_id = $1');
  expect(shape.columns).toEqual([
    'user_id',
    'task_id',
    'workspace_id',
    'project_id',
    'last_event_at',
    'read_at',
    'event_count',
    'kinds',
    'has_mention',
    'latest_kind',
    'latest_actor',
    'latest_summary',
  ]);
});

it('asks nothing of a connection that a pooler in front of Postgres refuses', async () => {
  // PgBouncer turns away a connection that starts with any setting but a few.
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const started = new Promise<string[]>((resolve) => {
    server.on('connection', (socket) => {
      socket.on('error', () => {});
      socket.once('data', (data) => {
        // The message's length and the protocol's version, then names and values in turn.
        const settings = data.subarray(8).toString().split('\0');
        resolve(settings.filter((name, index) => name && index % 2 === 0));
        const refusal = 'SFATAL\0C08P01\0Munsupported startup parameter\0\0';
        const header = Buffer.from('E....');
        header.writeInt32BE(refusal.length + 4, 1);
        socket.end(Buffer.concat([header, Buffer.from(refusal)]));
      });
    });
  });
  const { port } = server.address() as AddressInfo;
  await expect(hasThrowData(`postgres://throw:throw@127.0.0.1:${port}/throw`)).rejects.toThrow(
    /unsupported/,
  );
  const allowed = ['user', 'database', 'client_encoding', 'application_name'];
  expect((await started).filter((name) => !allowed.includes(name))).toEqual([]);
  server.close();
});

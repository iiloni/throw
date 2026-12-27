import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION, SUPPORTED_API_PROTOCOLS } from '@throw/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from './app';

const app = createApp();
const request = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set(API_PROTOCOL_HEADER, String(API_PROTOCOL_VERSION));
  return app.request(path, { ...init, headers });
};
const json = { 'Content-Type': 'application/json' };
const id = '0199a0a0-0000-7000-8000-000000000000';

describe('api', () => {
  it('reports health', async () => {
    const res = await request('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('rejects unauthenticated workspace and project writes', async () => {
    const workspace = { id, name: 'Work', position: 'a0' };
    const project = {
      id,
      workspaceId: id,
      name: 'Site',
      color: 'amber',
      icon: null,
      position: 'a0',
    };
    for (const [path, body] of [
      ['/api/workspaces', workspace],
      ['/api/projects', project],
    ] as const) {
      const create = await request(path, {
        method: 'POST',
        headers: json,
        body: JSON.stringify(body),
      });
      expect(create.status).toBe(401);
      const update = await request(`${path}/${id}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify({ name: 'Renamed' }),
      });
      expect(update.status).toBe(401);
      expect((await request(`${path}/${id}`, { method: 'DELETE' })).status).toBe(401);
    }
  });

  it('protects notification settings, reads, mutes and sync with both gates', async () => {
    for (const [method, path] of [
      ['GET', '/api/notifications/settings'],
      ['PATCH', '/api/notifications/settings'],
      ['POST', '/api/notifications/read'],
      ['PUT', `/api/notifications/muted-projects/${id}`],
      ['DELETE', `/api/notifications/muted-projects/${id}`],
      ['GET', '/api/shapes/notifications?offset=-1'],
    ] as const) {
      expect((await app.request(path, { method })).status).toBe(426);
      expect((await request(path, { method })).status).toBe(401);
    }
  });

  it('rejects unauthenticated shape requests', async () => {
    expect((await request('/api/shapes/workspaces?offset=-1')).status).toBe(401);
    expect((await request('/api/shapes/projects?offset=-1')).status).toBe(401);
  });
});

describe('protocol gate', () => {
  it('advertises the supported range without a protocol header', async () => {
    const res = await app.request('/api/compatibility');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ...SUPPORTED_API_PROTOCOLS,
      taskSize: true,
      statusColor: true,
      githubTaskLinks: true,
      githubReleases: true,
      adminUsers: true,
      mcpOauth: true,
      workflowInstructions: true,
      mcpInstructionWrites: true,
      mcpSettingWrites: true,
      commentReactions: true,
      customProjectIcons: true,
      commentReplies: true,
      agentAccess: true,
      multiAgentTokens: true,
      linkPreviews: true,
      reminders: true,
      commentReads: true,
      notifications: true,
      // Whether this machine has somewhere lasting for them.
      attachments: expect.any(Boolean),
      attachmentSync: true,
    });
  });

  it.each([
    ['the check a device learns it from', '/api/compatibility', 200],
    ['a refused protocol', '/api/shapes/projects?offset=-1', 426],
    ['a route it does not have', '/api/not-yet', 426],
    ['a file link without a ticket', `/api/attachments/${id}/content`, 401],
    ['a backup link without a ticket', '/api/admin/backups/backup.tar/download', 401],
  ])('marks %s as its own answer, readable from another origin', async (_name, path, status) => {
    const res = await app.request(path, { headers: { Origin: 'https://localhost' } });
    expect(res.status).toBe(status);
    expect(res.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain(API_PROTOCOL_HEADER);
  });

  // Only by the mark does a device tell an ended session from a 401 of a proxy's.
  it.each([
    ['GET', '/api/shapes/projects?offset=-1'],
    ['PATCH', `/api/tasks/${id}`],
    ['POST', '/api/attachments'],
    ['PUT', `/api/attachments/${id}/content`],
    ['GET', '/api/reminders/alarms'],
    ['GET', '/api/admin/users'],
    ['GET', '/api/admin/backups'],
    ['GET', '/api/updates'],
  ])('marks its 401 to %s %s, readable from another origin', async (method, path) => {
    const res = await request(path, { method, headers: { Origin: 'https://localhost' } });
    expect(res.status).toBe(401);
    expect(res.headers.get(API_PROTOCOL_HEADER)).toBe(String(SUPPORTED_API_PROTOCOLS.max));
    expect(res.headers.get('Access-Control-Expose-Headers')).toContain(API_PROTOCOL_HEADER);
  });

  it('answers health checks without a protocol header', async () => {
    expect((await app.request('/api/health')).status).toBe(200);
  });

  it.each([
    ['a missing header', undefined],
    ['a newer client', String(SUPPORTED_API_PROTOCOLS.max + 1)],
    ['a malformed header', '1.5'],
  ])('refuses data requests from %s', async (_name, header) => {
    const res = await app.request('/api/shapes/projects?offset=-1', {
      headers: header === undefined ? {} : { [API_PROTOCOL_HEADER]: header },
    });
    expect(res.status).toBe(426);
    expect(await res.json()).toMatchObject({
      code: 'INCOMPATIBLE_PROTOCOL',
      protocol: SUPPORTED_API_PROTOCOLS,
    });
  });
});

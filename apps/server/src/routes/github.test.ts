import {
  API_PROTOCOL_HEADER,
  API_PROTOCOL_VERSION,
  githubConnectionSchema,
  githubRepositoryConnectionSchema,
  NO_GITHUB_STATUS_RULES,
} from '@throw/shared';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import type { githubConnections } from '../db/schema';
import { connectionMetadata, repositoryConnectionMetadata } from './github';

const app = createApp();
const projectId = '019a0000-0000-7000-8000-000000000003';
const workspaceId = '019a0000-0000-7000-8000-000000000002';
const connectionId = '019a0000-0000-7000-8000-000000000001';
const withProtocol = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };

describe('GitHub connection routes', () => {
  it('need a session for every management route', async () => {
    const base = `/api/integrations/github/projects/${projectId}`;
    const workspace = `/api/integrations/github/workspaces/${workspaceId}/connections`;
    for (const [method, path] of [
      ['GET', base],
      ['POST', base],
      ['PATCH', base],
      ['DELETE', base],
      ['POST', `${base}/secret`],
      ['POST', `${base}/url`],
      ['POST', `${base}/backfill`],
      ['PATCH', `${base}/status-rules`],
      ['PUT', `${base}/connections/${connectionId}`],
      ['DELETE', `${base}/connections/${connectionId}`],
      ['POST', `${base}/connections/${connectionId}/backfill`],
      ['GET', workspace],
      ['POST', workspace],
      ['GET', `${workspace}/${connectionId}`],
      ['PATCH', `${workspace}/${connectionId}`],
      ['DELETE', `${workspace}/${connectionId}`],
      ['POST', `${workspace}/${connectionId}/secret`],
      ['POST', `${workspace}/${connectionId}/url`],
    ] as const) {
      const response = await app.request(path, {
        method,
        headers: { ...withProtocol, 'Content-Type': 'application/json' },
        body:
          method === 'GET' || method === 'DELETE' || method === 'PUT'
            ? undefined
            : '{"enabled":true}',
      });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('are behind the protocol gate, while GitHub’s receiver is not', async () => {
    const managed = await app.request(`/api/integrations/github/projects/${projectId}`);
    expect(managed.status).toBe(426);
    // GitHub sends no protocol header. A malformed token is refused before the database.
    const inbound = await app.request('/api/integrations/github/webhooks/not-a-token', {
      method: 'POST',
      body: '{}',
    });
    expect(inbound.status).toBe(404);
  });
});

describe('connectionMetadata', () => {
  it('says whether a token is stored without returning it or the webhook secret', () => {
    const row: typeof githubConnections.$inferSelect = {
      id: connectionId,
      workspaceId,
      repository: 'iiloni/throw',
      authMode: 'token',
      enabled: true,
      webhookToken: 'abcdefghijklmnopqrstuvwxyz012345',
      encryptedWebhookSecret: 'v1.secret-ciphertext',
      encryptedToken: 'v1.token-ciphertext',
      createdBy: 'user-1',
      lastDeliveryAt: new Date('2026-11-26T10:00:00.000Z'),
      lastDeliveryId: 'd-1',
      lastDeliveryEvent: 'ping',
      lastDeliveryStatus: 'ok',
      lastDeliveryDetail: null,
      createdAt: new Date('2026-11-25T10:00:00.000Z'),
      updatedAt: new Date('2026-11-26T10:00:00.000Z'),
    };
    const rules = { ...NO_GITHUB_STATUS_RULES, prMerged: '019a0000-0000-7000-8000-000000000004' };
    const view = (changes: Partial<typeof row> = {}) =>
      connectionMetadata({ ...row, ...changes }, projectId, rules);
    const metadata = view();
    expect(githubConnectionSchema.parse(metadata)).toEqual(metadata);
    expect(metadata).toMatchObject({
      id: connectionId,
      projectId,
      hasToken: true,
      canBackfill: true,
      webhookUrl:
        'http://localhost:3000/api/integrations/github/webhooks/abcdefghijklmnopqrstuvwxyz012345',
      lastDelivery: { id: 'd-1', event: 'ping', status: 'ok', detail: null },
      statusRules: {
        prDraftOpened: null,
        prReadyForReview: null,
        prMerged: '019a0000-0000-7000-8000-000000000004',
        prClosed: null,
        issueClosed: null,
      },
    });
    const text = JSON.stringify(metadata);
    expect(text).not.toContain('ciphertext');
    expect(text).not.toContain('createdBy');
    expect(view({ enabled: false }).canBackfill).toBe(false);
    expect(view({ authMode: 'webhook', encryptedToken: null }).canBackfill).toBe(false);
    expect(view({ authMode: 'webhook', encryptedToken: null }).hasToken).toBe(false);

    // The workspace's view lists the projects that follow it, and holds no secret either.
    const shared = repositoryConnectionMetadata(row, [projectId]);
    expect(githubRepositoryConnectionSchema.parse(shared)).toEqual(shared);
    expect(shared).toMatchObject({ id: connectionId, projectIds: [projectId], hasToken: true });
    expect(JSON.stringify(shared)).not.toContain('ciphertext');
  });
});

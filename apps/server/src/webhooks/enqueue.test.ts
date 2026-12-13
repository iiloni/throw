import { webhookPayloadSchema } from '@throw/shared';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { Transaction } from '../db/client';
import { buildPayload, followsChange, lockQuietWindows, queuePlan } from './enqueue';

const user = { userId: 'user-1' };
const token = {
  userId: 'user-1',
  workspaceId: '019a0000-0000-7000-8000-00000000000a',
  viaTokenName: 'Queue agent',
  tokenId: '019a0000-0000-7000-8000-00000000000b',
  viaAgentId: '019a0000-0000-7000-8000-00000000000e',
};
const projectId = '019a0000-0000-7000-8000-00000000000c';
const otherProject = '019a0000-0000-7000-8000-00000000000d';

describe('followsChange', () => {
  const workspaceWide = { projectId: null, ignoreTokenWrites: true, projectTrashed: false };
  const scoped = { projectId, ignoreTokenWrites: false, projectTrashed: false };

  it('skips token writes when the webhook ignores them', () => {
    const change = { projectId, entityType: 'task' as const, kind: 'updated' };
    expect(followsChange(workspaceWide, change, user)).toBe(true);
    expect(followsChange(workspaceWide, change, token)).toBe(false);
    expect(followsChange({ ...workspaceWide, ignoreTokenWrites: false }, change, token)).toBe(true);
  });

  it('limits a project webhook to its project', () => {
    expect(
      followsChange(scoped, { projectId, entityType: 'task' as const, kind: 'updated' }, token),
    ).toBe(true);
    expect(
      followsChange(
        scoped,
        { projectId: otherProject, entityType: 'task' as const, kind: 'updated' },
        user,
      ),
    ).toBe(false);
    expect(
      followsChange(
        scoped,
        { projectId: null, entityType: 'task' as const, kind: 'updated' },
        user,
      ),
    ).toBe(false);
  });

  it('keeps a trashed project quiet apart from its trashing', () => {
    const trashed = { ...scoped, projectTrashed: true };
    expect(
      followsChange(trashed, { projectId, entityType: 'project', kind: 'trashed' }, user),
    ).toBe(true);
    // A task trashed inside the trashed project is part of the quiet.
    expect(followsChange(trashed, { projectId, entityType: 'task', kind: 'trashed' }, user)).toBe(
      false,
    );
    expect(
      followsChange(trashed, { projectId, entityType: 'task' as const, kind: 'updated' }, user),
    ).toBe(false);
  });
});

describe('followsChange for a mention webhook (THR-216)', () => {
  const reviewer = '019a0000-0000-7000-8000-0000000000a1';
  const hook = {
    projectId: null,
    ignoreTokenWrites: false,
    projectTrashed: false,
    mentionAgentId: reviewer,
    agentReaches: true,
  };
  const comment = {
    projectId,
    entityType: 'comment' as const,
    kind: 'created',
    mentionedAgentIds: [reviewer],
  };

  it('follows only comments that newly mention its agent', () => {
    expect(followsChange(hook, comment, user)).toBe(true);
    expect(followsChange(hook, { ...comment, mentionedAgentIds: [] }, user)).toBe(false);
    expect(followsChange(hook, { ...comment, mentionedAgentIds: undefined }, user)).toBe(false);
    expect(followsChange(hook, { projectId, entityType: 'task', kind: 'updated' }, user)).toBe(
      false,
    );
    expect(followsChange(hook, { ...comment, entityType: 'project', kind: 'updated' }, user)).toBe(
      false,
    );
  });

  it('follows new replies to its agent’s comments as mentions (THR-251)', () => {
    const reply = { ...comment, mentionedAgentIds: [], repliedAgentId: reviewer };
    expect(followsChange(hook, reply, user)).toBe(true);
    expect(followsChange(hook, { ...reply, repliedAgentId: otherProject }, user)).toBe(false);
    expect(followsChange(hook, reply, { ...token, viaAgentId: reviewer })).toBe(false);
    expect(followsChange({ ...hook, agentReaches: false }, reply, user)).toBe(false);
  });

  it('stays quiet where its agent cannot act, or for the agent’s own comments', () => {
    expect(followsChange({ ...hook, agentReaches: false }, comment, user)).toBe(false);
    expect(followsChange(hook, comment, { ...token, viaAgentId: reviewer })).toBe(false);
    // Another agent's comment wakes it, unless the webhook ignores token writes.
    expect(followsChange(hook, comment, token)).toBe(true);
    expect(followsChange({ ...hook, ignoreTokenWrites: true }, comment, token)).toBe(false);
  });

  it('still keeps to its project', () => {
    expect(followsChange({ ...hook, projectId: otherProject }, comment, user)).toBe(false);
    expect(followsChange({ ...hook, projectId }, comment, user)).toBe(true);
  });
});

describe('followsChange for an agent-linked webhook of its project and mentions (THR-252)', () => {
  const orchestrator = '019a0000-0000-7000-8000-0000000000a2';
  const hook = {
    projectId,
    ignoreTokenWrites: false,
    projectTrashed: false,
    mentionAgentId: orchestrator,
    agentTrigger: 'project_and_mentions' as const,
    agentReaches: true,
  };
  const taskChange = { projectId, entityType: 'task' as const, kind: 'updated' };
  const mention = {
    projectId: otherProject,
    entityType: 'comment' as const,
    kind: 'created',
    mentionedAgentIds: [orchestrator],
  };

  it('follows every change in its project', () => {
    expect(followsChange(hook, taskChange, user)).toBe(true);
    expect(followsChange(hook, { projectId, entityType: 'comment', kind: 'created' }, user)).toBe(
      true,
    );
    expect(followsChange(hook, { ...taskChange, projectId: otherProject }, user)).toBe(false);
  });

  it('follows mentions and replies in any project the agent reaches, once each', () => {
    expect(followsChange(hook, mention, user)).toBe(true);
    expect(
      followsChange(
        hook,
        { ...mention, mentionedAgentIds: [], repliedAgentId: orchestrator },
        user,
      ),
    ).toBe(true);
    // A mention in its own project is one change, followed once.
    expect(followsChange(hook, { ...mention, projectId }, user)).toBe(true);
    // A plain comment elsewhere is not followed.
    expect(followsChange(hook, { ...mention, mentionedAgentIds: [] }, user)).toBe(false);
  });

  it('follows the agent: nothing while it cannot act, and never its own writes', () => {
    const away = { ...hook, agentReaches: false };
    expect(followsChange(away, taskChange, user)).toBe(false);
    expect(followsChange(away, mention, user)).toBe(false);
    const own = { ...token, viaAgentId: orchestrator };
    expect(followsChange(hook, taskChange, own)).toBe(false);
    expect(followsChange(hook, { ...mention, projectId }, own)).toBe(false);
    // Another agent's writes still wake it.
    expect(followsChange(hook, taskChange, token)).toBe(true);
  });

  it('keeps the agent’s mentions coming while its project is in the trash', () => {
    const trashed = { ...hook, projectTrashed: true };
    expect(followsChange(trashed, taskChange, user)).toBe(false);
    expect(followsChange(trashed, mention, user)).toBe(true);
  });

  it('as mentions alone, keeps the agent’s mentions to its project', () => {
    const mentions = { ...hook, agentTrigger: 'mentions' as const };
    expect(followsChange(mentions, taskChange, user)).toBe(false);
    expect(followsChange(mentions, mention, user)).toBe(false);
    expect(followsChange(mentions, { ...mention, projectId }, user)).toBe(true);
  });
});

describe('buildPayload', () => {
  const deliveryId = '019a0000-0000-7000-8000-000000000001';
  const occurredAt = new Date('2026-11-22T10:00:00.000Z');

  it('identifies GitHub to new receivers while keeping the v1 machine actor kind', () => {
    const payload = buildPayload(
      deliveryId,
      {
        event: 'task.updated',
        workspaceId: token.workspaceId,
        projectId,
        entityType: 'task',
        kind: 'updated',
      },
      { integration: 'github' },
      'THR',
      occurredAt,
    );
    expect(webhookPayloadSchema.parse(payload).actor).toEqual({
      kind: 'token',
      viaTokenName: 'GitHub',
      integration: 'github',
    });
  });

  it('describes a task change with its key and status, without content', () => {
    const payload = buildPayload(
      deliveryId,
      {
        event: 'task.updated',
        workspaceId: token.workspaceId,
        projectId,
        entityType: 'task',
        kind: 'updated',
        taskId: '019a0000-0000-7000-8000-00000000000e',
        taskNumber: 12,
        changedFields: ['statusId', 'position'],
        statusTo: { id: '019a0000-0000-7000-8000-00000000000f', name: 'Done', category: 'done' },
      },
      token,
      'THR',
      occurredAt,
    );
    expect(webhookPayloadSchema.parse(payload)).toEqual(payload);
    expect(payload).toEqual({
      deliveryId,
      event: 'task.updated',
      workspaceId: token.workspaceId,
      projectId,
      projectKey: 'THR',
      entityType: 'task',
      kind: 'updated',
      taskId: '019a0000-0000-7000-8000-00000000000e',
      taskKey: 'THR-12',
      actor: { kind: 'token', viaTokenName: 'Queue agent' },
      changedFields: ['statusId', 'position'],
      statusTo: { id: '019a0000-0000-7000-8000-00000000000f', name: 'Done', category: 'done' },
      occurredAt: '2026-11-22T10:00:00.000Z',
    });
  });

  it('leaves out task fields for structure changes and names a user actor', () => {
    const payload = buildPayload(
      deliveryId,
      {
        event: 'structure.updated',
        workspaceId: token.workspaceId,
        projectId,
        entityType: 'status',
        kind: 'created',
        changedFields: ['status.name'],
      },
      user,
      null,
      occurredAt,
    );
    expect(webhookPayloadSchema.parse(payload)).toEqual(payload);
    expect(payload).not.toHaveProperty('taskId');
    expect(payload).not.toHaveProperty('statusTo');
    expect(payload.actor).toEqual({ kind: 'user', viaTokenName: null });
  });
});

describe('queuePlan', () => {
  const atOnce = { id: 'at-once', quietWindowSeconds: 0 };
  const patient = { id: 'patient', quietWindowSeconds: 30 };
  const slower = { id: 'slower', quietWindowSeconds: 600 };

  it('folds task and structure changes for quiet webhooks and sends the rest at once', () => {
    for (const key of [`task:${projectId}`, `structure:${projectId}`]) {
      const plan = queuePlan([atOnce, patient, slower], key);
      expect(plan.quiet).toEqual([patient, slower]);
      expect(plan.folding).toEqual([patient, slower]);
      expect(plan.direct).toEqual([{ target: atOnce, waitSeconds: null }]);
    }
  });

  it('queues a comment on its own to wait out each quiet window, unfolded', () => {
    const plan = queuePlan([atOnce, patient, slower], null);
    // Quiet webhooks still push back everything they have waiting.
    expect(plan.quiet).toEqual([patient, slower]);
    expect(plan.folding).toEqual([]);
    expect(plan.direct).toEqual([
      { target: atOnce, waitSeconds: null },
      { target: patient, waitSeconds: 30 },
      { target: slower, waitSeconds: 600 },
    ]);
  });

  it('sends everything at once without a window', () => {
    for (const key of ['task:1', 'structure:1', null]) {
      const plan = queuePlan([atOnce], key);
      expect(plan.quiet).toEqual([]);
      expect(plan.folding).toEqual([]);
      expect(plan.direct).toEqual([{ target: atOnce, waitSeconds: null }]);
    }
  });

  it('folds for a paused webhook without a window, and queues its comments to be held', () => {
    const paused = { ...atOnce, paused: true };
    const folding = queuePlan([paused, patient], 'task:1');
    expect(folding.quiet).toEqual([paused, patient]);
    expect(folding.folding).toEqual([paused, patient]);
    expect(folding.direct).toEqual([]);
    // The worker holds it until quiet mode ends.
    expect(queuePlan([paused], null).direct).toEqual([{ target: paused, waitSeconds: null }]);
  });
});

it('locks quiet windows once per workspace, whatever the spelling of its ID', async () => {
  const execute = vi.fn(async (_query: SQL) => []);
  const transaction = { execute } as unknown as Transaction;
  await lockQuietWindows(transaction, token.workspaceId);
  await lockQuietWindows(transaction, token.workspaceId.toUpperCase());
  const dialect = new PgDialect();
  const queries = execute.mock.calls.map(([query]) => dialect.sqlToQuery(query));
  expect(queries[0]?.sql).toContain('pg_advisory_xact_lock');
  expect(queries[0]?.params).toEqual([`webhooks/${token.workspaceId}`]);
  expect(queries[1]).toEqual(queries[0]);
});

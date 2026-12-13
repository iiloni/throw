import { describe, expect, it } from 'vitest';
import {
  activityPushSchema,
  activityPushTag,
  activityPushText,
  type NotificationSummary,
  pushesActivity,
} from './notifications';
import { pushMessageSchema } from './reminders';

const summary: NotificationSummary = { taskKey: 'THR-42', title: 'Ship pushes' };

describe('pushesActivity', () => {
  it('rings nothing when off, only mentions and replies for mentions, and anything for all', () => {
    expect(pushesActivity('off', ['mention', 'reply', 'comment'])).toBe(false);
    expect(pushesActivity('mentions', ['comment'])).toBe(false);
    expect(pushesActivity('mentions', ['status'])).toBe(false);
    expect(pushesActivity('mentions', ['mention', 'comment'])).toBe(true);
    expect(pushesActivity('mentions', ['reply'])).toBe(true);
    expect(pushesActivity('all', ['created'])).toBe(true);
    expect(pushesActivity('all', [])).toBe(false);
  });
});

describe('activityPushText', () => {
  it('names the task and who did what', () => {
    const agent = { kind: 'agent', agentId: crypto.randomUUID(), name: 'Orchestrator' } as const;
    expect(activityPushText('mention', agent, summary)).toEqual({
      title: 'THR-42 · Ship pushes',
      body: 'Orchestrator mentioned you',
    });
    const alice = { kind: 'user', id: 'u', name: 'Alice' } as const;
    expect(activityPushText('reply', alice, summary).body).toBe('Alice replied to you');
    expect(activityPushText('comment', alice, summary).body).toBe('Alice commented');
    expect(activityPushText('created', { ...alice, name: ' ' }, summary).body).toBe(
      'Someone created it',
    );
    const status = { id: crypto.randomUUID(), name: 'Merging', category: 'active' } as const;
    expect(activityPushText('status', { kind: 'github' }, { ...summary, status }).body).toBe(
      'GitHub moved it to Merging',
    );
  });

  it('shortens a long title and keeps the key when there is none', () => {
    const { title } = activityPushText(
      'comment',
      { kind: 'github' },
      {
        ...summary,
        title: 'x'.repeat(500),
      },
    );
    expect(title.length).toBeLessThan(220);
    expect(title.endsWith('…')).toBe(true);
    expect(activityPushText('comment', { kind: 'github' }, { ...summary, title: '' }).title).toBe(
      'THR-42',
    );
    const long = { kind: 'user', id: 'u', name: 'N'.repeat(10_000) } as const;
    expect(activityPushText('comment', long, summary).body).toBe(`${'N'.repeat(79)}… commented`);
    const status = { id: crypto.randomUUID(), name: 'S'.repeat(500), category: 'done' } as const;
    expect(activityPushText('status', { kind: 'github' }, { ...summary, status }).body).toBe(
      `GitHub moved it to ${'S'.repeat(79)}…`,
    );
  });
});

describe('pushMessageSchema', () => {
  it('reads reminder and activity pushes apart', () => {
    const taskId = crypto.randomUUID();
    const reminder = { type: 'reminder', taskId, title: 'Ship', body: 'Today', userId: 'u' };
    expect(pushMessageSchema.parse(reminder)).toEqual(reminder);
    const activity = {
      type: 'activity',
      taskId,
      title: 'THR-42 · Ship pushes',
      body: 'Alice commented',
      userId: 'u',
      workspaceId: crypto.randomUUID(),
      projectId: crypto.randomUUID(),
      taskKey: 'THR-42',
      notificationKind: 'comment',
      commentId: crypto.randomUUID(),
      tag: activityPushTag('u', taskId),
    };
    expect(pushMessageSchema.parse(activity)).toEqual(activityPushSchema.parse(activity));
    expect(pushMessageSchema.safeParse({ ...activity, tag: undefined }).success).toBe(false);
    expect(activity.tag).toBe(`throw-activity:u:${taskId}`);
  });
});

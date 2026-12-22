import { describe, expect, it } from 'vitest';
import { actorName, addressed, notificationSummary } from './summary';

const status = {
  id: '00000000-0000-7000-8000-000000000001',
  name: 'In Review',
  category: 'active',
} as const;
const summary = { taskKey: 'THR-1', title: 'Ship it' };

describe('notificationSummary', () => {
  it('leads with a mention, then the latest change, then the count', () => {
    expect(
      notificationSummary({
        kinds: ['mention', 'comment', 'status'],
        hasMention: true,
        eventCount: 3,
        latestKind: 'status',
        latestSummary: { ...summary, status },
      }),
    ).toBe('Mentioned you · Moved to In Review · 3 updates');
  });

  it('names a reply, and does not repeat the comment it was', () => {
    expect(
      notificationSummary({
        kinds: ['reply'],
        hasMention: false,
        eventCount: 1,
        latestKind: 'reply',
        latestSummary: summary,
      }),
    ).toBe('Replied to you');
  });

  it('puts the latest kind first among the rest', () => {
    expect(
      notificationSummary({
        kinds: ['status', 'comment'],
        hasMention: false,
        eventCount: 2,
        latestKind: 'comment',
        latestSummary: summary,
      }),
    ).toBe('Commented · Moved · 2 updates');
  });

  it('says a task was created', () => {
    expect(
      notificationSummary({
        kinds: ['created'],
        hasMention: false,
        eventCount: 1,
        latestKind: 'created',
        latestSummary: summary,
      }),
    ).toBe('Created');
  });
});

describe('addressed', () => {
  it('prefers a mention over a reply', () => {
    expect(addressed({ kinds: ['reply'], hasMention: true })).toBe('mention');
    expect(addressed({ kinds: ['comment', 'reply'], hasMention: false })).toBe('reply');
    expect(addressed({ kinds: ['comment'], hasMention: false })).toBeNull();
  });
});

describe('actorName', () => {
  it('names GitHub and everyone else by name', () => {
    expect(actorName({ kind: 'github' })).toBe('GitHub');
    expect(actorName({ kind: 'user', id: 'u', name: 'Ada' })).toBe('Ada');
  });
});

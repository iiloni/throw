import { type ActivityPush, activityPushTag, type NotificationKind } from '@throw/shared';
import { describe, expect, it } from 'vitest';
import { BURST_LIMIT, gatherPushes, type QueuedPush } from './push';

const workspaceId = '00000000-0000-7000-8000-000000000000';
const taskId = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

function push(userId: string, n: number, kind: NotificationKind, body: string = kind): QueuedPush {
  const message: ActivityPush = {
    type: 'activity',
    taskId: taskId(n),
    title: `ACT-${n} · Task`,
    body,
    userId,
    workspaceId,
    projectId: workspaceId,
    taskKey: `ACT-${n}`,
    notificationKind: kind,
    tag: activityPushTag(userId, taskId(n)),
  };
  return { userId, message };
}

const bodies = (pushes: QueuedPush[]) =>
  pushes.map(({ userId, message }) => [userId, message.body]);

describe('gatherPushes', () => {
  it('keeps the latest push per reader and task, unless an earlier one is about them', () => {
    expect(
      bodies(
        gatherPushes([
          push('a', 1, 'comment', 'first'),
          push('a', 1, 'status', 'second'),
          push('b', 1, 'mention'),
          push('b', 1, 'status'),
          push('b', 1, 'reply'),
        ]),
      ),
    ).toEqual([
      ['a', 'second'],
      ['b', 'reply'],
    ]);
  });

  it('folds a burst past the limit into one push for the rest, keeping mentions', () => {
    const burst = [
      push('a', 1, 'mention'),
      ...Array.from({ length: 6 }, (_, index) => push('a', index + 2, 'status')),
      push('b', 1, 'status'),
    ];
    const gathered = gatherPushes(burst);
    const forA = gathered.filter(({ userId }) => userId === 'a').map(({ message }) => message);
    expect(forA).toHaveLength(BURST_LIMIT);
    expect(forA[0]).toMatchObject({
      taskId: null,
      title: `${7 - (BURST_LIMIT - 1)} more tasks changed`,
      body: 'ACT-2, ACT-3, ACT-4, ACT-5',
      notificationKind: null,
      tag: activityPushTag('a', null),
      workspaceId,
    });
    expect(forA.slice(1).map((message) => message.taskKey)).toEqual(['ACT-6', 'ACT-7', 'ACT-1']);
    expect(gathered.filter(({ userId }) => userId === 'b')).toHaveLength(1);
  });

  it('sends a burst at the limit whole', () => {
    const burst = Array.from({ length: BURST_LIMIT }, (_, index) => push('a', index, 'comment'));
    expect(gatherPushes(burst)).toEqual(burst);
  });
});

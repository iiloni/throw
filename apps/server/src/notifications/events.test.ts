import {
  compatibilitySchema,
  DEFAULT_NOTIFICATION_SETTINGS as defaults,
  markNotificationsReadSchema,
  parseMentionHref,
} from '@throw/shared';
import { expect, it } from 'vitest';
import { notificationKinds } from './events';

const comment = {
  kind: 'comment',
  commentId: 'c',
  mentioned: ['a'],
  repliedTo: 'a',
  created: true,
} as const;

it('chooses the most specific enabled reason once for each reader', () => {
  expect(notificationKinds(comment, 'a', defaults)).toEqual(['mention', 'reply', 'comment']);
  expect(notificationKinds(comment, 'b', defaults)).toEqual(['comment']);
  expect(notificationKinds(comment, 'a', { ...defaults, comments: false })).toEqual([
    'mention',
    'reply',
  ]);
  expect(notificationKinds(comment, 'a', { ...defaults, mentionsAndReplies: false })).toEqual([
    'comment',
  ]);
  expect(notificationKinds({ ...comment, created: false }, 'a', defaults)).toEqual(['mention']);
  expect(notificationKinds({ ...comment, created: false }, 'b', defaults)).toEqual([]);
});

it('accepts the user spelling of a person link without changing the canonical kind', () => {
  expect(parseMentionHref('throw-mention:user:a%3Ab')).toEqual({ kind: 'person', id: 'a:b' });
});

it('defaults older servers to no support and rejects empty, oversized and mixed reads', () => {
  expect(compatibilitySchema.parse({ min: 1, max: 1 }).notifications).toBe(false);
  const id = '0199a0a0-0000-7000-8000-000000000000';
  const readAt = '2026-01-01T00:00:00.000Z';
  for (const input of [
    [],
    Array(2001).fill({ taskId: id, readAt }),
    { workspaceId: id, before: readAt, reads: [] },
    [{ taskId: id, readAt, userId: 'someone' }],
  ])
    expect(markNotificationsReadSchema.safeParse(input).success).toBe(false);
});

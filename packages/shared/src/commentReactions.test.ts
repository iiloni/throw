import { describe, expect, it } from 'vitest';
import {
  type CommentReaction,
  createCommentReactionSchema,
  groupReactions,
  isSingleEmoji,
  normalizeEmoji,
  QUICK_REACTIONS,
  reactionEmojiSchema,
} from './commentReactions';

describe('reaction emoji', () => {
  it('stores each emoji in one fully-qualified form', () => {
    expect(normalizeEmoji('❤')).toBe('❤️');
    expect(normalizeEmoji('❤️')).toBe('❤️');
    expect(normalizeEmoji('👍️')).toBe('👍');
    expect(normalizeEmoji(' 🚀 ')).toBe('🚀');
    expect(normalizeEmoji('#⃣')).toBe('#️⃣');
    // A skin tone follows the pictograph directly.
    expect(normalizeEmoji('☝🏽')).toBe('☝🏽');
    expect(normalizeEmoji('❤‍🔥')).toBe('❤️‍🔥');
  });

  it('accepts one emoji of any kind', () => {
    for (const emoji of [...QUICK_REACTIONS, '👍🏽', '👨‍👩‍👧‍👦', '🇨🇦', '🏳️‍🌈', '#️⃣', '🏴󠁧󠁢󠁳󠁣󠁴󠁿', '✔️'])
      expect(reactionEmojiSchema.parse(emoji), emoji).toBe(normalizeEmoji(emoji));
  });

  it('refuses text, several emoji and empty values', () => {
    for (const value of ['', ' ', 'ok', '👍👍', '👍 ok', '1', '🇨', '<b>', '👍'.repeat(40)])
      expect(reactionEmojiSchema.safeParse(value).success, value).toBe(false);
    expect(isSingleEmoji('x'.repeat(10))).toBe(false);
  });

  it('keeps the quick set canonical', () => {
    for (const emoji of QUICK_REACTIONS) expect(normalizeEmoji(emoji)).toBe(emoji);
  });

  it('takes only an id, comment and emoji from a client', () => {
    const request = {
      id: '018f0000-0000-7000-8000-000000000001',
      commentId: '018f0000-0000-7000-8000-000000000002',
      emoji: '❤',
    };
    expect(createCommentReactionSchema.parse(request).emoji).toBe('❤️');
    expect(createCommentReactionSchema.safeParse({ ...request, userId: 'x' }).success).toBe(false);
  });
});

describe('groupReactions', () => {
  const reaction = (
    id: string,
    emoji: string,
    fields: Partial<CommentReaction> = {},
  ): CommentReaction => ({
    id: `018f0000-0000-7000-8000-00000000000${id}`,
    workspaceId: '018f0000-0000-7000-8000-00000000000a',
    projectId: '018f0000-0000-7000-8000-00000000000b',
    taskId: '018f0000-0000-7000-8000-00000000000c',
    commentId: '018f0000-0000-7000-8000-00000000000d',
    userId: 'me',
    viaTokenName: null,
    emoji,
    createdAt: `2026-12-01T10:00:0${id}.000Z`,
    ...fields,
  });

  it('groups by emoji in the order each was first used, and finds the person’s own', () => {
    const groups = groupReactions(
      [
        reaction('3', '👍', { userId: 'other' }),
        reaction('1', '👀', { viaTokenName: 'Agent' }),
        reaction('2', '👍'),
        reaction('4', '👀', { userId: 'other' }),
      ],
      'me',
    );
    expect(groups.map(({ emoji, reactions }) => [emoji, reactions.length])).toEqual([
      ['👀', 2],
      ['👍', 2],
    ]);
    // An agent's reaction through the person's token is not the person's own.
    expect(groups[0]!.mine).toBeUndefined();
    expect(groups[1]!.mine?.id).toBe(reaction('2', '👍').id);
    expect(groupReactions([reaction('2', '👍')], null)[0]!.mine).toBeUndefined();
  });
});

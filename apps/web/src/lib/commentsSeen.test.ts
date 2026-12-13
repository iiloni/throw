import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type CommentsSeen,
  commentsSeenKey,
  markCommentsSeen,
  newestCommentAt,
  readCommentsSeen,
  SEEN_TASK_LIMIT,
  seenAt,
  useCommentsSeen,
  useMarkCommentsSeen,
  withTaskSeen,
} from './commentsSeen';

const key = 'throw-comments-seen:test:me';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('comments seen', () => {
  it('keys the record by server and account, and keeps none signed out', () => {
    expect(commentsSeenKey('me')).toBe(`throw-comments-seen:${window.location.origin}:me`);
    expect(commentsSeenKey('other')).not.toBe(commentsSeenKey('me'));
    expect(commentsSeenKey(null)).toBeNull();
  });

  it('starts the record on first read, so earlier comments count as read', () => {
    const { result } = renderHook(() => useCommentsSeen(key));
    const seen = result.current;
    expect(seen).not.toBeNull();
    expect(seen?.tasks).toEqual({});
    expect(seen?.since).toBeLessThanOrEqual(Date.now());
    expect(readCommentsSeen(key)).toEqual(seen);
  });

  it('reads a task as seen up to the later of its own time and the start', () => {
    const seen: CommentsSeen = { since: 100, tasks: { a: 300, b: 50 } };
    expect(seenAt(seen, 'a')).toBe(300);
    expect(seenAt(seen, 'b')).toBe(100);
    expect(seenAt(seen, 'c')).toBe(100);
  });

  it('counts read times synced from other devices when they are later', () => {
    const seen: CommentsSeen = { since: 100, tasks: { a: 300 } };
    const reads = new Map([
      ['a', 200],
      ['b', 500],
      ['c', 50],
    ]);
    expect(seenAt(seen, 'a', reads)).toBe(300);
    expect(seenAt(seen, 'b', reads)).toBe(500);
    expect(seenAt(seen, 'c', reads)).toBe(100);
  });

  it('only ever moves a task forward', () => {
    const seen: CommentsSeen = { since: 100, tasks: { a: 300 } };
    expect(withTaskSeen(seen, 'a', 200)).toBe(seen);
    expect(withTaskSeen(seen, 'b', 90)).toBe(seen);
    expect(withTaskSeen(seen, 'a', Number.NEGATIVE_INFINITY)).toBe(seen);
    expect(withTaskSeen(seen, 'a', 400)).toEqual({ since: 100, tasks: { a: 400 } });
  });

  it('folds the oldest tasks into the start past the limit, lighting nothing up', () => {
    const tasks = Object.fromEntries(
      Array.from({ length: SEEN_TASK_LIMIT }, (_, index) => [`t${index}`, 1000 + index]),
    );
    const next = withTaskSeen({ since: 0, tasks }, 'new', 5000);
    expect(Object.keys(next.tasks)).toHaveLength(SEEN_TASK_LIMIT);
    expect(next.since).toBe(1000);
    expect(next.tasks.t0).toBeUndefined();
    expect(next.tasks.new).toBe(5000);
    // Dropped tasks still read as seen up to where they were.
    expect(seenAt(next, 't0')).toBe(1000);
  });

  it('marks the newest dated comment, leaving pending ones out', () => {
    expect(
      newestCommentAt([
        { createdAt: '2026-12-01T10:00:00.000Z' },
        { createdAt: null },
        { createdAt: '2026-12-02T10:00:00.000Z' },
      ]),
    ).toBe(Date.parse('2026-12-02T10:00:00.000Z'));
    expect(newestCommentAt([{ createdAt: null }])).toBe(Number.NEGATIVE_INFINITY);
  });

  it('records comments while they are shown, and tells readers', () => {
    localStorage.setItem(key, JSON.stringify({ since: 0, tasks: {} }));
    markCommentsSeen(key, 'other', 1);
    expect(readCommentsSeen(key)).toEqual({ since: 0, tasks: { other: 1 } });
    const seen = renderHook(() => useCommentsSeen(key));
    const comments = [{ createdAt: '2026-12-02T10:00:00.000Z' }];
    const { rerender } = renderHook(({ shown }) => useMarkCommentsSeen(key, 'a', comments, shown), {
      initialProps: { shown: false },
    });
    expect(seen.result.current?.tasks.a).toBeUndefined();
    act(() => rerender({ shown: true }));
    expect(seen.result.current?.tasks.a).toBe(Date.parse('2026-12-02T10:00:00.000Z'));
  });
});

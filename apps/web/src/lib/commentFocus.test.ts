import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FOCUS_COMMENT_EVENT,
  focusComment,
  hasPendingComment,
  takePendingComment,
} from './commentFocus';

afterEach(() => {
  takePendingComment('t');
});

describe('focusComment', () => {
  it('hands the comment to its own task once and tells an open timeline', () => {
    const heard = vi.fn();
    window.addEventListener(FOCUS_COMMENT_EVENT, heard);
    focusComment('t', 'c');
    window.removeEventListener(FOCUS_COMMENT_EVENT, heard);
    expect(heard).toHaveBeenCalledOnce();
    expect(takePendingComment('other')).toBeNull();
    expect(takePendingComment('t')).toBe('c');
    expect(takePendingComment('t')).toBeNull();
  });

  it('lets a comment go when its task took too long to open', () => {
    focusComment('t', 'c');
    expect(takePendingComment('t', Date.now() + 61_000)).toBeNull();
  });

  it('says a comment waits for its task without taking it', () => {
    focusComment('t', 'c');
    expect(hasPendingComment('other')).toBe(false);
    expect(hasPendingComment('t')).toBe(true);
    expect(hasPendingComment('t', Date.now() + 61_000)).toBe(false);
    expect(takePendingComment('t')).toBe('c');
    expect(hasPendingComment('t')).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { parentLosingOpenSubtask } from './parentAutoComplete';

const open = { parentId: 'p', trashed: false, category: 'active' as const };

describe('parentLosingOpenSubtask', () => {
  it('is the parent an open subtask leaves by closing, trash, purge or a move', () => {
    expect(parentLosingOpenSubtask(open, { ...open, category: 'done' })).toBe('p');
    expect(parentLosingOpenSubtask(open, { ...open, category: 'cancelled' })).toBe('p');
    expect(parentLosingOpenSubtask(open, { ...open, trashed: true })).toBe('p');
    expect(parentLosingOpenSubtask(open, { ...open, parentId: 'q' })).toBe('p');
    expect(parentLosingOpenSubtask(open, { ...open, parentId: null })).toBe('p');
    expect(parentLosingOpenSubtask(open, null)).toBe('p');
  });

  it('is none while the work stays open, was already finished or had no parent', () => {
    expect(parentLosingOpenSubtask(open, { ...open, category: 'backlog' })).toBeNull();
    const closed = { ...open, category: 'done' as const };
    expect(parentLosingOpenSubtask(closed, { ...closed, category: 'cancelled' })).toBeNull();
    expect(parentLosingOpenSubtask(closed, { ...closed, trashed: true })).toBeNull();
    expect(parentLosingOpenSubtask(closed, null)).toBeNull();
    const trashed = { ...open, trashed: true };
    expect(parentLosingOpenSubtask(trashed, { ...trashed, category: 'done' })).toBeNull();
    expect(parentLosingOpenSubtask(trashed, null)).toBeNull();
    const top = { ...open, parentId: null };
    expect(parentLosingOpenSubtask(top, { ...top, category: 'done' })).toBeNull();
    expect(parentLosingOpenSubtask(top, { ...top, parentId: 'p' })).toBeNull();
  });
});

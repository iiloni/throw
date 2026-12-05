import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { neighbours, stepped, useHeldOrder } from './reorder';

const a = { id: 'a' };
const b = { id: 'b' };
const c = { id: 'c' };

describe('neighbours', () => {
  it('are the rows either side, or null at an end', () => {
    expect(neighbours([a, b, c], 'b')).toEqual({ before: a, after: c });
    expect(neighbours([a, b, c], 'a')).toEqual({ before: null, after: b });
    expect(neighbours([a, b, c], 'c')).toEqual({ before: b, after: null });
  });
});

describe('stepped', () => {
  it('moves a row by places, and refuses to move it past an end', () => {
    expect(stepped([a, b, c], 'c', -1)).toEqual([a, c, b]);
    expect(stepped([a, b, c], 'a', 2)).toEqual([b, c, a]);
    expect(stepped([a, b, c], 'a', -1)).toBeNull();
    expect(stepped([a, b, c], 'c', 1)).toBeNull();
    expect(stepped([a, b, c], 'missing', 1)).toBeNull();
  });
});

describe('useHeldOrder', () => {
  it('writes a dropped row between its new neighbours, and holds the order until it lands', () => {
    const move = vi.fn();
    const { result, rerender } = renderHook(({ rows }) => useHeldOrder(rows, move), {
      initialProps: { rows: [a, b, c] },
    });
    act(() => result.current.reorder([b, a, c]));
    expect(result.current.rows).toEqual([b, a, c]);
    expect(move).not.toHaveBeenCalled();
    act(() => {
      result.current.drop('a');
    });
    expect(move).toHaveBeenCalledExactlyOnceWith('a', b, c);
    expect(result.current.rows).toEqual([b, a, c]);
    // The collection catches up: its own order shows from then on.
    rerender({ rows: [b, a, c] });
    expect(result.current.rows).toEqual([b, a, c]);
    rerender({ rows: [a, b, c] });
    expect(result.current.rows).toEqual([a, b, c]);
  });

  it('writes nothing for a row let go where it started', () => {
    const move = vi.fn();
    const { result } = renderHook(() => useHeldOrder([a, b, c], move));
    act(() => result.current.reorder([b, a, c]));
    act(() => result.current.reorder([a, b, c]));
    let moved = true;
    act(() => {
      moved = result.current.drop('a');
    });
    expect(moved).toBe(false);
    expect(move).not.toHaveBeenCalled();
  });

  it('steps a row one place at a time', () => {
    const move = vi.fn();
    const { result } = renderHook(() => useHeldOrder([a, b, c], move));
    act(() => {
      result.current.step('c', -1);
    });
    expect(move).toHaveBeenCalledExactlyOnceWith('c', a, b);
    expect(result.current.rows).toEqual([a, c, b]);
    act(() => {
      result.current.step('a', -1);
    });
    expect(move).toHaveBeenCalledTimes(1);
  });
});

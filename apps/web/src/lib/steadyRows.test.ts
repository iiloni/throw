import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { LOCAL_WRITE_MS, RESET_HOLD_MS, steadyRows, useSteadyRows } from './steadyRows';

describe('steadyRows', () => {
  it('keeps the rows shown while a collection is emptied and refilled', () => {
    let state = steadyRows({ rows: [], emptySince: null }, ['a', 'b'], 0);
    state = steadyRows(state, [], 100);
    expect(state).toEqual({ rows: ['a', 'b'], emptySince: 100 });
    state = steadyRows(state, [], 900);
    expect(state.rows).toEqual(['a', 'b']);
    state = steadyRows(state, ['a', 'b', 'c'], 1200);
    expect(state).toEqual({ rows: ['a', 'b', 'c'], emptySince: null });
  });

  it('lets the rows go once they stay away', () => {
    let state = steadyRows({ rows: ['a'], emptySince: null }, [], 0);
    state = steadyRows(state, [], RESET_HOLD_MS);
    expect(state).toEqual({ rows: [], emptySince: null });
    // And an empty collection afterwards is shown empty at once.
    expect(steadyRows(state, [], RESET_HOLD_MS + 1).rows).toEqual([]);
  });

  it('shows a collection that was never filled as it is', () => {
    expect(steadyRows({ rows: [], emptySince: null }, [], 0)).toEqual({
      rows: [],
      emptySince: null,
    });
  });

  it('lets rows go at once when this device emptied the collection itself', () => {
    const state = steadyRows({ rows: ['a'], emptySince: null }, [], 5000, 4800);
    expect(state).toEqual({ rows: [], emptySince: null });
    // A reset long after the last local write is still held.
    expect(
      steadyRows({ rows: ['a'], emptySince: null }, [], 5000 + LOCAL_WRITE_MS, 4800).rows,
    ).toEqual(['a']);
  });
});

describe('useSteadyRows', () => {
  it('holds rows through an emptying, but never across to another key', () => {
    const { result, rerender } = renderHook(({ rows, key }) => useSteadyRows(rows, key), {
      initialProps: { rows: ['a comment'], key: 'task-a' },
    });
    rerender({ rows: [], key: 'task-a' });
    expect(result.current).toEqual(['a comment']);
    rerender({ rows: ['a comment'], key: 'task-a' });
    rerender({ rows: [], key: 'task-b' });
    expect(result.current).toEqual([]);
  });

  it('hands on the same array until a row changes, comes or goes', () => {
    const [first, second] = [{ id: 1 }, { id: 2 }];
    const { result, rerender } = renderHook(({ rows }) => useSteadyRows(rows), {
      initialProps: { rows: [first, second] },
    });
    const shown = result.current;
    // As a live query does when its collection has caught up.
    rerender({ rows: [first, second] });
    expect(result.current).toBe(shown);
    for (const rows of [[first, { id: 2 }], [first], [second, first], [second, first, { id: 3 }]]) {
      rerender({ rows });
      expect(result.current).toBe(rows);
    }
  });
});

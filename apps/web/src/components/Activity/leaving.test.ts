import { afterEach, describe, expect, it, vi } from 'vitest';

const writes = vi.hoisted(() => ({
  markNotificationRead: vi.fn(),
  markAllNotificationsRead: vi.fn(),
}));
vi.mock('@/lib/notificationsState', () => writes);

const { LEAVE_STAGGER, LEAVE_STAGGER_CARDS, leaveOf, leaveSteps, planLeave, readAll, readRow } =
  await import('./leaving');
const { curves } = await import('@/lib/motion');

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('leaving', () => {
  const at = { card: 'a', index: 0 };
  it('folds a card nothing here read where it stands', () => {
    expect(leaveOf('unplanned')).toBeNull();
    const now = { delayMs: 0, curve: curves.fold };
    expect(leaveSteps(null, at, false)).toEqual({
      direction: 1,
      slide: null,
      fade: now,
      close: now,
    });
  });

  it('slides a read card off sideways, then closes the list over it', () => {
    readRow({ taskId: 'a', lastEventAt: '2026-12-13T10:00:00.000Z' });
    expect(writes.markNotificationRead).toHaveBeenCalledWith('a', '2026-12-13T10:00:00.000Z');
    const steps = leaveSteps(leaveOf('a'), at, false);
    expect(steps).toMatchObject({ direction: 1, slide: { delayMs: 0 }, fade: { delayMs: 0 } });
    expect(steps.close!.delayMs).toBeGreaterThan(0);
    expect(steps.close!.delayMs).toBeLessThan(curves.fold.duration * 1000);
  });

  it('only folds the place of a card a swipe already threw off; its task’s others slide', () => {
    planLeave('b', { direction: -1, swipedCard: 'b:1' });
    expect(leaveSteps(leaveOf('b'), { card: 'b:1', index: 0 }, false)).toMatchObject({
      direction: -1,
      slide: null,
      close: { delayMs: 0 },
    });
    expect(leaveSteps(leaveOf('b'), { card: 'b:2', index: 3 }, false)).toMatchObject({
      direction: -1,
      slide: { delayMs: 0 },
    });
  });

  it('staggers catching up from the top, the cards past the first few going together', () => {
    const rows = Array.from({ length: LEAVE_STAGGER_CARDS + 3 }, (_, n) => ({ taskId: `r${n}` }));
    readAll(rows, 'ws', 'project');
    expect(writes.markAllNotificationsRead).toHaveBeenCalledWith('ws', 'project');
    // By where each card stood, which may be several cards to a task.
    const delays = rows.map(
      (row, index) =>
        leaveSteps(leaveOf(row.taskId), { card: row.taskId, index }, false).slide!.delayMs,
    );
    expect(delays.slice(0, 3)).toEqual([0, LEAVE_STAGGER * 1000, 2 * LEAVE_STAGGER * 1000]);
    expect(delays.at(-1)).toBeCloseTo(LEAVE_STAGGER_CARDS * LEAVE_STAGGER * 1000);
    expect(delays.at(-2)).toBeCloseTo(LEAVE_STAGGER_CARDS * LEAVE_STAGGER * 1000);
  });

  it('fades in place with reduced motion', () => {
    planLeave('c');
    expect(leaveSteps(leaveOf('c'), at, true)).toEqual({
      direction: 1,
      slide: null,
      fade: { delayMs: 0, curve: curves.fade },
      close: null,
    });
  });

  it('forgets a plan whose write failed, or whose card never left', () => {
    writes.markNotificationRead.mockImplementationOnce(() => {
      throw new Error('offline store');
    });
    expect(() => readRow({ taskId: 'd', lastEventAt: '2026-12-13T10:00:00.000Z' })).toThrow();
    expect(leaveOf('d')).toBeNull();
    vi.useFakeTimers();
    planLeave('e');
    vi.advanceTimersByTime(5_000);
    expect(leaveOf('e')).toBeNull();
  });
});

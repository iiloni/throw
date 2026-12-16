import type { TaskNotification } from '@throw/shared';
import { curves } from '@/lib/motion';
import { markAllNotificationsRead, markNotificationRead } from '@/lib/notificationsState';

/**
 * How an Unread card leaves once its task is read (THR-292), as a notification leaves Android's
 * shade: it slides out sideways and fades, then the list closes over where it was. Catching up
 * the whole list sends the cards off one after another from the top, as Clear all does.
 *
 * The read goes through the outbox, and its row leaves the list the moment it applies, so the
 * card's way out is planned just before the write and read when its exit begins.
 */
export type Leave = {
  /** Which way it slides: right (1) or left (-1). */
  direction: 1 | -1;
  /** How long it waits for the cards above it to set off (s). */
  delay: number;
  /** A swipe already carried the card off: only the space it leaves folds away. */
  swiped: boolean;
};

/** How long after the card before it each card sets off when the whole list is caught up (s). */
export const LEAVE_STAGGER = 0.04;
/** Cards past this many set off with the last of them, so a long list empties as quickly. */
export const LEAVE_STAGGER_CARDS = 8;
/** How far through its slide a card is when the list starts closing over it. */
const CLOSE_AFTER = 0.6;
/** A plan whose card never left (its write did not apply) is forgotten after this long (ms). */
const PLAN_MS = 3_000;

const SLIDE: Leave = { direction: 1, delay: 0, swiped: false };
const plans = new Map<string, Leave & { at: number }>();

export function planLeave(taskId: string, leave: Partial<Leave> = {}) {
  plans.set(taskId, { ...SLIDE, ...leave, at: Date.now() });
}

/**
 * How a task's card leaves, as planned, or null when nothing here read it: a filter left it out,
 * or another device read it, and it folds away where it is.
 */
export function leaveOf(taskId: string): Leave | null {
  const plan = plans.get(taskId);
  if (!plan || Date.now() - plan.at > PLAN_MS) return null;
  return plan;
}

/** One part of a card's way out: when it starts, and on which curve. */
export type LeaveStep = { delayMs: number; curve: typeof curves.fold | typeof curves.fade };

/**
 * A card's way out, from wherever it stands: its slide off (which way, or none), its fade, and
 * its place folding shut. Each runs by painted frames (`animateSteady`), since the read's write
 * and the list's render land in the opening frames and would make a timed slide jump.
 */
export type LeaveSteps = {
  direction: 1 | -1;
  slide: LeaveStep | null;
  fade: LeaveStep;
  close: LeaveStep | null;
};

export function leaveSteps(leave: Leave | null, reducedMotion: boolean): LeaveSteps {
  if (reducedMotion)
    return { direction: 1, slide: null, fade: { delayMs: 0, curve: curves.fade }, close: null };
  const now = { delayMs: 0, curve: curves.fold };
  // Read elsewhere, left out by a filter, or already thrown off by a swipe: its place folds.
  if (!leave || leave.swiped)
    return { direction: leave?.direction ?? 1, slide: null, fade: now, close: now };
  const slide = { delayMs: leave.delay * 1000, curve: curves.fold };
  return {
    direction: leave.direction,
    slide,
    fade: slide,
    close: {
      delayMs: (leave.delay + curves.fold.duration * CLOSE_AFTER) * 1000,
      curve: curves.fold,
    },
  };
}

/** Reads one task's activity, its card leaving as `leave` says. Throws as the write does. */
export function readRow(
  row: Pick<TaskNotification, 'taskId' | 'lastEventAt'>,
  leave?: Partial<Leave>,
) {
  planLeave(row.taskId, leave);
  try {
    markNotificationRead(row.taskId, row.lastEventAt);
  } catch (error) {
    plans.delete(row.taskId);
    throw error;
  }
}

/**
 * Catches up `rows` (the list's unread rows in its order) and everything else in its scope,
 * their cards leaving one after another from the top.
 */
export function readAll(
  rows: readonly Pick<TaskNotification, 'taskId'>[],
  workspaceId: string,
  projectId?: string,
) {
  for (const [index, row] of rows.entries())
    planLeave(row.taskId, { delay: Math.min(index, LEAVE_STAGGER_CARDS) * LEAVE_STAGGER });
  markAllNotificationsRead(workspaceId, projectId);
}

import { useEffect, useLayoutEffect } from 'react';
import { useTasksCovered } from '@/lib/collections';
import { flushTaskDescription } from '@/lib/descriptionEditing';
import { useAwaitingSync } from '@/lib/syncStatus';
import {
  createTask,
  discardUntouchedTask,
  moveTask,
  nestTask,
  parentsFirst,
  promoteSubtask,
  sendTask,
  updateTask,
} from '@/lib/tasks';
import { overrideTarget, useBoardSettingsOf } from './boardSettings';
import { putBack } from './carry';
import { configureDrag, drag } from './drag';
import { type BoardData, laneOf, ownStatusId, type Place, shownMembers } from './model';
import {
  type BoardActions,
  type BoardState,
  board,
  leaveTask,
  receiveBoard,
  update,
} from './state';

function attempt(write: () => void) {
  try {
    write();
    return true;
  } catch {
    return false;
  }
}

/** The writes a board makes the same way whichever tasks it shows. */
export const taskWrites = {
  beforeLeave: flushTaskDescription,
  discard: (id: string) => void attempt(() => discardUntouchedTask(id)),
  rename: (id: string, title: string) => updateTask(id, { title }),
  // A task purged or a status deleted on another device cannot be moved to; the board
  // falls back to what sync has.
  place: (id: string, place: Place) => attempt(() => moveTask(id, place)),
  send: (ids: string[], statusId: string) =>
    // Last first, so the first lands on top. Every card is tried, whichever fail.
    parentsFirst([...ids].reverse())
      .map((id) => attempt(() => sendTask(id, statusId)))
      .every(Boolean),
  nest: (id: string, parentId: string) => attempt(() => nestTask(id, parentId)),
  promote: (id: string, to: Place | { statusId: string }) => attempt(() => promoteSubtask(id, to)),
} satisfies Omit<BoardActions, 'create'>;

/**
 * The workspace board's writes while it is one project's board (`alignedBoard`): a move to a
 * lane goes to each task's own status of that name, from the workspace's own `data`. Shown one
 * project alone, it adds tasks to that project as a project board does; across several, new
 * work is captured through the palette, which asks which project it belongs to.
 */
export function alignedWrites(data: BoardData, projectIds: readonly string[]): BoardActions {
  const own = (id: string, statusId: string) => ownStatusId(data, id, statusId);
  const shown = shownMembers(data.project, projectIds);
  const only = shown.length === 1 ? shown[0]! : null;
  return {
    ...taskWrites,
    place: (id, place) => taskWrites.place(id, { ...place, statusId: own(id, place.statusId) }),
    send: (ids, statusId) => {
      const sends = new Map<string, string[]>();
      for (const id of ids) {
        const target = own(id, statusId);
        sends.set(target, [...(sends.get(target) ?? []), id]);
      }
      return [...sends].map(([target, group]) => taskWrites.send(group, target)).every(Boolean);
    },
    promote: (id, to) => taskWrites.promote(id, { ...to, statusId: own(id, to.statusId) }),
    ...(only && {
      create: (statusId?: string) =>
        createTask(only.id, {
          statusId: statusId && only.statuses.find((status) => laneOf(status) === statusId)?.id,
          title: 'New task',
        }),
    }),
  };
}

/**
 * Whether the tasks a board shows can still be older than the server's: whatever the device has is
 * shown while its collections load, and for a moment longer a change that an earlier page sent.
 * Offline they are all there is.
 */
export function useCatchingUp(isLoading: boolean) {
  const isCovered = useTasksCovered();
  return useAwaitingSync(isLoading || isCovered, 0);
}

/**
 * What a board's boundary does around the data it adapts: hands it to the board, applies the
 * device's board settings, and lets Escape put back, deselect or close, in that order.
 */
export function useBoardBoundary(
  data: BoardData,
  actions: BoardActions,
  awaitingTasks: boolean,
  catchingUp = false,
) {
  // The board's own settings, read from its data: the store may still show the board before.
  const { settings } = useBoardSettingsOf(overrideTarget(data.project));
  configureDrag({ heldColumn: settings.heldColumn });
  useLayoutEffect(() => {
    receiveBoard(data, actions, awaitingTasks, catchingUp);
  }, [data, actions, awaitingTasks, catchingUp]);
  useEffect(() => {
    function close(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        drag.get() ||
        document.querySelector('[role="menu"], [role="dialog"]')
      )
        return;
      const { carrying, selection } = board.get();
      if (carrying) putBack();
      else if (selection.length > 0) update({ selection: [] });
      else leaveTask();
    }
    window.addEventListener('keydown', close);
    return () => window.removeEventListener('keydown', close);
  }, []);
}

/**
 * The open task and the trail it was opened along. A subtask opened from its parent's pane
 * covers that pane, which stays to go back to.
 */
export function taskScreens(data: BoardData, state: BoardState) {
  const findTask = (id: string | null) =>
    [...data.tasks, ...(data.hiddenTasks ?? [])].find((task) => task.id === id);
  const openTask = findTask(state.openTaskId);
  const screens = openTask
    ? [...state.taskTrail.map(findTask), openTask].filter((task) => task !== undefined)
    : [];
  return { openTask, screens };
}

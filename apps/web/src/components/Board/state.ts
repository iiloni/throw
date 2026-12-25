import { positionBetween } from '@throw/shared';
import { useEffect, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { isDesktop } from '@/lib/media';
import { crossFadeLayout } from '@/lib/pageTransition';
import {
  readPreference,
  usePersistentState,
  watchPreferences,
  writePreference,
} from '@/lib/storage';
import { createStore } from '@/lib/store';
import {
  effectiveSettings,
  overrideTarget,
  setBoardSetting,
  setDefaultSetting,
  useBoardSettingsOf,
  useDefaultBoardSettings,
} from './boardSettings';
import {
  type BoardFilter,
  type BoardSort,
  chosenFilters,
  compareByField,
  EMPTY_FILTER,
  isFiltering,
  matchingIds,
  sortOrder,
} from './filter';
import type { BoardData } from './model';
import {
  type Category,
  canNest,
  compareClosed,
  compareTasks,
  DEFAULT_PRIORITY,
  groupByPriority,
  isCard,
  isClosed,
  type LaneTarget,
  movedElsewhere,
  moveTo,
  type Place,
  type Priority,
  type Project,
  placementPlace,
  placeOf,
  resolveSend,
  sendToStatus,
  statusById,
  statusColumn,
  statusLane,
  subtasksOf,
  type Task,
  targetCategory,
  targetLane,
  workspaceLanes,
} from './model';
import { rememberTaskOrigin } from './taskTransition';

export { type BoardSettings, boardSettingsSchema } from './boardSettings';

/** The board whose own settings apply now, or null where boards follow the default. */
function settingsTarget(state: BoardState) {
  return state.boards.length === 0 ? null : overrideTarget(shown(state).project);
}

/**
 * The settings of the board on screen: the default, with a project board's own laid over it
 * (THR-299). The workspace board, and anything shown with no board, reads the default.
 */
export function useBoardSettings() {
  return useBoardSettingsOf(useSettingsTarget()).settings;
}

/** The board whose own settings apply on screen, or null where the default does. */
export function useSettingsTarget() {
  return useSyncExternalStore(board.subscribe, () => settingsTarget(board.get()));
}

/**
 * Applies the Scrollbars setting to the whole document, for every overlay scrollbar: boards,
 * menus, pickers, dialogs and Settings alike. It is the default's alone; no board sets it.
 */
export function useScrollbarSetting() {
  const { scrollbars } = useDefaultBoardSettings();
  useEffect(() => {
    document.documentElement.toggleAttribute('data-hide-scrollbars', !scrollbars);
    return () => document.documentElement.removeAttribute('data-hide-scrollbars');
  }, [scrollbars]);
}

/**
 * Shows subtasks as cards on every board that follows the default. The board state carries
 * the shown board's value so its selections stay pure functions of that state.
 */
export function setSubtasksAsCards(value: boolean) {
  setDefaultSetting('subtasksAsCards', value);
}

/** Shows subtasks as cards on the board on screen: its own setting, or the default's for the workspace board. */
export function toggleSubtasksAsCards(value: boolean) {
  const target = settingsTarget(board.get());
  if (target === null) setDefaultSetting('subtasksAsCards', value);
  else setBoardSetting(target, 'subtasksAsCards', value);
}

/**
 * Keeps the board state's `subtasksAsCards` on the shown board's setting as the default or
 * the board's own changes, in this tab or another.
 */
function followSubtasksAsCards() {
  const state = board.get();
  const value = effectiveSettings(settingsTarget(state)).subtasksAsCards;
  if (state.subtasksAsCards !== value) update({ subtasksAsCards: value });
}
watchPreferences(followSubtasksAsCards);

/**
 * Columns folded to a strip, kept on the device as Catch keeps its deck's. A project board
 * keeps the ids of its folded active statuses under its own key, which a phone's pager also
 * skips. The workspace board keeps a flag per lane, by its id (a category and a status name),
 * so a lane stays folded across workspaces and filters; a lane never folded or opened follows
 * the flag its category had before lanes, which leaves Cancelled folded at first.
 */
const collapsedSchema = z.array(z.string());
const foldedSchema = z.object({
  backlog: z.boolean().default(false),
  active: z.boolean().default(false),
  done: z.boolean().default(false),
  cancelled: z.boolean().default(true),
});
const FOLDED_KEY = 'throw-workspace-board-folded';
const lanesFoldedSchema = z.record(z.string(), z.boolean());
const LANES_FOLDED_KEY = 'throw-workspace-board-lanes-folded';
const collapsedKey = (projectId: string) => `throw-board-collapsed:${projectId}`;
const storedFolded = () => readPreference(FOLDED_KEY, foldedSchema, foldedSchema.parse({}));

const storedLanesFolded = () => readPreference(LANES_FOLDED_KEY, lanesFoldedSchema, {});

/** Whether a workspace board column is folded: its own choice, or its category's from before. */
function laneFolded(
  columnId: string,
  lanes: Record<string, boolean>,
  folded: z.infer<typeof foldedSchema>,
) {
  const category = targetCategory(columnId) ?? targetLane(columnId)?.category ?? null;
  if (category === null) return false;
  return lanes[columnId] ?? folded[category];
}

/**
 * Columns that fold themselves while they hold no cards and open when one arrives (THR-291),
 * kept on the device per board and column. Each remembers whether it was empty when last
 * seen and how it is folded now: the column emptying or filling sets the fold to match, and
 * folding or opening it by hand holds until it next does. Empty counts every card in the
 * column, whatever the search or filters leave, so nothing folds as a search is typed. The
 * workspace board counts what the projects it shows put in the column.
 */
const autoFoldSchema = z.record(z.string(), z.object({ empty: z.boolean(), folded: z.boolean() }));
type AutoFolds = z.infer<typeof autoFoldSchema>;
const autoFoldKey = (boardId: string) => `throw-board-auto-fold:${boardId}`;
const storedAutoFolds = (boardId: string): AutoFolds =>
  readPreference(autoFoldKey(boardId), autoFoldSchema, {});

/**
 * Which columns of the board shown are folded. A column is an active status's id on a project
 * board, or a lane (`lane:active:review`) on the workspace board.
 */
export function useCollapsedColumns(project: Project) {
  const [ids] = usePersistentState(collapsedKey(project.id), collapsedSchema, []);
  const [folded] = usePersistentState(FOLDED_KEY, foldedSchema, foldedSchema.parse({}));
  const [lanes] = usePersistentState(LANES_FOLDED_KEY, lanesFoldedSchema, {});
  const [auto] = usePersistentState(autoFoldKey(project.id), autoFoldSchema, {});
  const workspace = project.members !== undefined;
  return {
    isCollapsed: (columnId: string) =>
      auto[columnId]?.folded ??
      (workspace ? laneFolded(columnId, lanes, folded) : ids.includes(columnId)),
    setCollapsed: (columnId: string, value: boolean) => setCollapsed(project, columnId, value),
    /** Whether the column folds itself while empty. */
    foldsWhenEmpty: (columnId: string) => auto[columnId] !== undefined,
    setFoldsWhenEmpty: (columnId: string, value: boolean) =>
      setFoldsWhenEmpty(project, columnId, value),
  };
}

function setCollapsed(project: Project, columnId: string, value: boolean) {
  const auto = storedAutoFolds(project.id);
  const entry = auto[columnId];
  if (entry) {
    if (entry.folded !== value)
      writePreference(autoFoldKey(project.id), {
        ...auto,
        // Chosen for the column as shown, which can differ from when it was last seen while the
        // board catches up.
        [columnId]: { empty: shownEmpty(project, columnId) ?? entry.empty, folded: value },
      });
    return;
  }
  setFolded(project, columnId, value);
}

/** The fold a column keeps while it does not fold itself. */
function setFolded(project: Project, columnId: string, value: boolean) {
  if (project.members !== undefined) {
    const lanes = storedLanesFolded();
    if (laneFolded(columnId, lanes, storedFolded()) !== value)
      writePreference(LANES_FOLDED_KEY, { ...lanes, [columnId]: value });
    return;
  }
  const ids = readPreference(collapsedKey(project.id), collapsedSchema, []);
  if (ids.includes(columnId) === value) return;
  writePreference(
    collapsedKey(project.id),
    value ? [...ids, columnId] : ids.filter((id) => id !== columnId),
  );
}

function storedCollapsed(project: Project, columnId: string) {
  return project.members !== undefined
    ? laneFolded(columnId, storedLanesFolded(), storedFolded())
    : readPreference(collapsedKey(project.id), collapsedSchema, []).includes(columnId);
}

/**
 * Turns a column's auto fold on, folding it at once if it is empty, or off, leaving it as it
 * is shown: turning the setting off never moves the board.
 */
export function setFoldsWhenEmpty(project: Project, columnId: string, value: boolean) {
  const auto = storedAutoFolds(project.id);
  const entry = auto[columnId];
  if (value === (entry !== undefined)) return;
  if (entry) {
    writePreference(
      autoFoldKey(project.id),
      Object.fromEntries(Object.entries(auto).filter(([id]) => id !== columnId)),
    );
    setFolded(project, columnId, entry.folded);
    return;
  }
  const empty = shownEmpty(project, columnId);
  const folded = empty ?? storedCollapsed(project, columnId);
  writePreference(autoFoldKey(project.id), {
    ...auto,
    [columnId]: { empty: empty ?? folded, folded },
  });
}

/** Whether a project's column is shown without cards, or null while the board does not show it. */
function shownEmpty(project: Project, columnId: string) {
  const state = board.get();
  return state.boards.length > 0 && !state.awaitingTasks && shown(state).project.id === project.id
    ? columnEmpty(state, columnId)
    : null;
}

/** Whether a column of the board shown holds no cards at all, whatever search and filters leave. */
export function isColumnEmpty(columnId: string) {
  const state = board.get();
  return state.boards.length > 0 && columnEmpty(state, columnId) === true;
}

/**
 * Whether a column of the board shown holds no cards, as synced: a card carried from the
 * keyboard counts where it was picked up, and search and filters are left out. Null when the
 * board has no such column.
 */
function columnEmpty(state: BoardState, columnId: string): boolean | null {
  const data = shown(state);
  const { project } = data;
  const statusIds = project.statuses.some((status) => status.id === columnId)
    ? [columnId]
    : project.members !== undefined
      ? workspaceLanes(project, state.filter.projectIds).find((lane) => lane.id === columnId)
          ?.statusIds
      : undefined;
  if (!statusIds) return null;
  return !data.tasks.some(
    (task) => statusIds.includes(task.statusId) && isCard(data, task, state.subtasksAsCards),
  );
}

/**
 * The columns that fold themselves follow the board's cards: one that emptied or filled since
 * it was last seen folds or opens to match, which also ends a fold made by hand. It reads what
 * the board holds, so it waits while tasks are still loading, and a held card's sync waits in
 * `receiveBoard` (a column never folds out from under a drag). Rows arrive, the preference
 * changes and the columns spring as a manual fold does, in one render.
 *
 * The rows a device starts from can be older than what it last showed. So while they catch up, a
 * column that merely differs from when it was last seen waits (THR-336); one that changes on
 * screen, as a drop does it, still folds or opens at once.
 */
let autoFoldsSeen: BoardState | null = null;
function settleAutoFolds() {
  const state = board.get();
  if (carryOpened && !state.carrying) leaveCarryOpened(null);
  if (state.boards.length === 0 || state.awaitingTasks) return;
  const data = shown(state);
  const seen = autoFoldsSeen;
  if (
    seen &&
    shown(seen) === data &&
    seen.catchingUp === state.catchingUp &&
    seen.subtasksAsCards === state.subtasksAsCards &&
    seen.filter.projectIds === state.filter.projectIds
  )
    return;
  autoFoldsSeen = state;
  const before = seen?.catchingUp && shown(seen).project.id === data.project.id ? seen : null;
  const auto = storedAutoFolds(data.project.id);
  let next: AutoFolds | null = null;
  for (const [columnId, entry] of Object.entries(auto)) {
    const empty = columnEmpty(state, columnId);
    if (empty === null || empty === entry.empty) continue;
    if (state.catchingUp && (!before || columnEmpty(before, columnId) !== !empty)) continue;
    next = { ...(next ?? auto), [columnId]: { empty, folded: empty } };
  }
  if (next) writePreference(autoFoldKey(data.project.id), next);
}

/**
 * An auto-collapsed column a card carried from the keyboard opened, as it opens any folded
 * column, so the card it focuses stays on screen: carried on or put back, the column folds
 * again while it is still empty; set down in it, it fills and stays open.
 */
let carryOpened: { boardId: string; columnId: string } | null = null;

/** Whether a column folds itself and is folded now because it is empty. */
function foldedWhileEmpty(state: BoardState, columnId: string) {
  const entry = storedAutoFolds(shown(state).project.id)[columnId];
  return entry?.folded === true && columnEmpty(state, columnId) === true;
}

/** Folds the column a carry opened again, unless the card is still in it (`column`). */
function leaveCarryOpened(column: string | null) {
  const opened = carryOpened;
  if (!opened || opened.columnId === column) return;
  carryOpened = null;
  const state = board.get();
  const auto = storedAutoFolds(opened.boardId);
  const entry = auto[opened.columnId];
  if (
    !entry ||
    entry.folded ||
    shown(state).project.id !== opened.boardId ||
    columnEmpty(state, opened.columnId) !== true
  )
    return;
  writePreference(autoFoldKey(opened.boardId), {
    ...auto,
    [opened.columnId]: { ...entry, folded: true },
  });
}

/** The column the carried card is shown in now, when it is one that folds. */
function carriedColumn(state: BoardState) {
  const carrying = state.carrying;
  if (!carrying) return null;
  return foldingColumnOf(current(state).project, carrying.preview, state.filter.projectIds);
}

/**
 * The desktop column a task's card shows in, when it is one that folds: an active status's
 * column on a project board, its status's lane or category on the workspace board as the
 * projects it shows (`projectIds`) mirror it.
 */
export function foldingColumnOf(project: Project, task: Task, projectIds: readonly string[] = []) {
  const status = statusById(project, task.statusId);
  if (!status) return null;
  if (project.members !== undefined) return statusColumn(project, projectIds, status.id);
  return status.category === 'active' ? status.id : null;
}

/**
 * Opens the folded column a card is in, so what takes the person to the card (a task opened
 * from search or a link, a card carried from the keyboard) finds it there, as Catch's deck
 * opens a column a keyboard selection lands in. A phone leaves its folds alone: the task
 * covers the board there, and a card's column was never the page on screen in any case.
 */
function expandColumnOf(state: BoardState, taskId: string) {
  if (!isDesktop()) return true;
  const { project, tasks } = current(state);
  const task = tasks.find((item) => item.id === taskId);
  if (!task || !isCard(current(state), task, state.subtasksAsCards)) return true;
  // Its status has yet to sync (tasks can land before statuses), so its column is not known.
  if (!statusById(project, task.statusId)) return false;
  const column = foldingColumnOf(project, task, state.filter.projectIds);
  if (column) setCollapsed(project, column, false);
  return true;
}

/**
 * The open task, when it opened before the board knew its status: its column opens once the
 * status syncs, and only then, so a column folded after that stays folded.
 */
let unfolding: string | null = null;

/** A side zone is a strip, a single column, or a gallery across the whole board. */
export type ZoneState = 'strip' | 'panel' | 'full';
/** The resting state a rail returns to when leaving its full gallery via Escape. */
export type CollapsedZoneState = Exclude<ZoneState, 'full'>;

/**
 * How wide each desktop rail is open as a panel, when its edge has been dragged; null is the
 * single column. Kept on the device, as the task pane's split is in Catch.
 */
const railWidthsSchema = z.object({
  backlog: z.number().positive().nullable().default(null),
  closed: z.number().positive().nullable().default(null),
});
export type RailWidths = z.infer<typeof railWidthsSchema>;
const RAIL_WIDTHS_KEY = 'throw-board-rail-widths';

export function useRailWidths() {
  return usePersistentState(RAIL_WIDTHS_KEY, railWidthsSchema, railWidthsSchema.parse({}));
}

export function setRailWidth(zone: keyof RailWidths, width: number | null) {
  const widths = readPreference(RAIL_WIDTHS_KEY, railWidthsSchema, railWidthsSchema.parse({}));
  const value = width === null ? null : Math.round(width);
  if (widths[zone] !== value) writePreference(RAIL_WIDTHS_KEY, { ...widths, [zone]: value });
}

/**
 * A rail whose edge is held, and the width it is dragged to. The board lays out around it
 * from this, without springs, until it is let go.
 */
export const railResize = createStore<{ zone: keyof RailWidths; width: number } | null>(null);

/**
 * How wide the desktop task split pane is, without its grip and margin. Kept on the device
 * and shared across project boards and the cross-project board.
 */
export const DEFAULT_TASK_PANE_WIDTH = 440;
const taskPaneWidthSchema = z.number().finite().positive();
const TASK_PANE_WIDTH_KEY = 'throw-task-pane-width';

export function useTaskPaneWidth() {
  return usePersistentState(TASK_PANE_WIDTH_KEY, taskPaneWidthSchema, DEFAULT_TASK_PANE_WIDTH);
}

export function setTaskPaneWidth(width: number) {
  if (!Number.isFinite(width) || width <= 0) return;
  const value = Math.round(width);
  if (readPreference(TASK_PANE_WIDTH_KEY, taskPaneWidthSchema, DEFAULT_TASK_PANE_WIDTH) !== value)
    writePreference(TASK_PANE_WIDTH_KEY, value);
}

/**
 * Clamps a task pane width to the frame's limits without altering the stored preference.
 * Before the frame has been measured (`frameWidth <= 0`), only the minimum applies.
 */
export function clampTaskPaneWidth(width: number, frameWidth: number, min: number) {
  if (frameWidth <= 0) return Math.max(min, width);
  const max = Math.max(min, frameWidth * 0.62);
  return Math.min(max, Math.max(min, width));
}

/**
 * Whether the desktop task pane takes the whole board's width, as Catch's “Expand note”
 * does. Kept on the device, so the next task opens the same way, until it is collapsed again.
 */
const TASK_PANE_EXPANDED_KEY = 'throw-task-pane-expanded';
const taskPaneExpandedSchema = z.boolean();

export function useTaskPaneExpanded() {
  return usePersistentState(TASK_PANE_EXPANDED_KEY, taskPaneExpandedSchema, false);
}

export function setTaskPaneExpanded(expanded: boolean) {
  if (readPreference(TASK_PANE_EXPANDED_KEY, taskPaneExpandedSchema, false) !== expanded)
    writePreference(TASK_PANE_EXPANDED_KEY, expanded);
}

/**
 * The task pane's width while its split handle is held, or null at rest. Kept in a store so
 * the board beside it tracks the drag without writing to storage on every frame.
 */
export const taskPaneResize = createStore<number | null>(null);

/**
 * The workspace board's project filter, kept on the device per workspace board (spec, "The
 * cross-project board"), so leaving the board or reloading it keeps the projects chosen. The
 * board's filter holds the chosen projects that still exist; what is stored keeps the rest, so a
 * project that syncs late or comes back is chosen again.
 */
const projectScopeSchema = z.array(z.string());
const projectScopeKey = (boardId: string) => `throw-board-projects:${boardId}`;

function storedScope(data: BoardData): string[] {
  const members = data.project.members;
  if (!members) return [];
  const ids = readPreference(projectScopeKey(data.project.id), projectScopeSchema, []);
  return ids.filter((id) => members.some((member) => member.id === id));
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** Keeps a changed project filter for the workspace board on screen. */
function keepScope(state: BoardState, projectIds: string[]) {
  const data = shown(state);
  if (!data?.project.members) return;
  const key = projectScopeKey(data.project.id);
  if (!sameIds(readPreference(key, projectScopeSchema, []), projectIds))
    writePreference(key, projectIds);
}

export type BoardState = {
  boards: BoardData[];
  /** Null only in the mock prototype. The drag step will extend this boundary. */
  actions: BoardActions | null;
  awaitingTasks: boolean;
  /** The rows shown are the device's own, which sync has yet to bring up to date. */
  catchingUp: boolean;
  projectId: string;
  backlog: ZoneState;
  closed: ZoneState;
  /** The state each rail was in before entering its full gallery, for Escape to restore. */
  railBeforeFull: Record<keyof RailWidths, CollapsedZoneState>;
  /**
   * A strip a mouse has rested on, shown open over the columns for a glance until the pointer
   * leaves it. Its rail is still a strip, so the columns keep their places and nothing is kept.
   */
  railPeek: keyof RailWidths | null;
  /** A status id, or null for every status in the zone. */
  backlogFilter: string | null;
  closedFilter: string | null;
  subtasksAsCards: boolean;
  selection: string[];
  openTaskId: string | null;
  /** The tasks the open one was opened from, innermost last: where leaving it goes back to. */
  taskTrail: string[];
  /** Cards whose subtask underlay is unfolded. */
  expanded: string[];
  /**
   * A card picked up from the keyboard: the task as it was when picked up, and where it is
   * being carried. The board shows it there; nothing is written until it is set down.
   */
  carrying: { taskId: string; seen: Task; preview: Task } | null;
  announcement: string;
  /** A task just created, whose title is waiting to be written. */
  newTaskId: string | null;
  /**
   * Search and filters narrowing the cards shown; view state, never kept, but for the
   * workspace board's project filter, which the device keeps.
   */
  filter: BoardFilter;
  /** The columns' order: the board's own, or the temporary size sort. */
  sort: BoardSort;
  /** The desktop search bar is open over the board. */
  searching: boolean;
};

export function initialBoard(boards: BoardData[] = []): BoardState {
  return {
    boards,
    projectId: boards[0]?.project.id ?? '',
    actions: null,
    awaitingTasks: false,
    catchingUp: false,
    backlog: window.innerWidth >= 1180 ? 'panel' : 'strip',
    closed: 'strip',
    railBeforeFull: { backlog: 'panel', closed: 'panel' },
    railPeek: null,
    backlogFilter: null,
    closedFilter: null,
    subtasksAsCards: effectiveSettings(overrideTarget(boards[0]?.project)).subtasksAsCards,
    selection: [],
    openTaskId: null,
    taskTrail: [],
    expanded: [],
    carrying: null,
    announcement: '',
    newTaskId: null,
    filter: EMPTY_FILTER,
    sort: 'priority',
    searching: false,
  };
}

export const board = createStore<BoardState>(initialBoard());

export function update(
  change: Partial<BoardState> | ((state: BoardState) => Partial<BoardState>),
  origin?: HTMLElement | null,
) {
  const state = board.get();
  const next = typeof change === 'function' ? change(state) : change;
  if (
    state.openTaskId &&
    'openTaskId' in next &&
    next.openTaskId !== state.openTaskId &&
    state.actions?.beforeLeave?.(state.openTaskId) === false
  )
    return;
  const moving = 'openTaskId' in next && next.openTaskId !== state.openTaskId;
  // Any change to a peeked rail's own state settles it: opened, it stays; closed, it goes.
  const peekSettles = state.railPeek !== null && state.railPeek in next && !('railPeek' in next);
  // Returning down the trail finds its task where it was left, so only a new opening grows.
  if (moving && next.openTaskId && !isDesktop() && !state.taskTrail.includes(next.openTaskId))
    rememberTaskOrigin(next.openTaskId, origin);
  // Opening a task any other way starts a new trail.
  board.set({
    ...state,
    ...(moving && !('taskTrail' in next) ? { taskTrail: [] } : {}),
    ...(peekSettles ? { railPeek: null } : {}),
    ...next,
  });
  if (moving)
    unfolding =
      next.openTaskId && !expandColumnOf(board.get(), next.openTaskId) ? next.openTaskId : null;
  // A new subtask left as it was made was never wanted: it goes rather than stay untitled.
  if (moving && fresh !== null && fresh === state.openTaskId) {
    fresh = null;
    state.actions?.discard?.(state.openTaskId);
  }
}

/**
 * A subtask or related task opened from a pane goes back to that pane when left. Following a
 * relation back to a task already earlier in the trail unwinds to it instead of stacking a
 * duplicate screen key.
 */
export function openSubtask(taskId: string, origin?: HTMLElement | null) {
  update((state) => {
    if (state.openTaskId === taskId) return {};
    const at = state.taskTrail.indexOf(taskId);
    if (at >= 0) return { openTaskId: taskId, taskTrail: state.taskTrail.slice(0, at) };
    return {
      openTaskId: taskId,
      taskTrail: state.openTaskId ? [...state.taskTrail, state.openTaskId] : [],
    };
  }, origin);
}

/** A subtask just added from its parent's pane, until the board has its row to open. */
let added: { taskId: string; parentId: string } | null = null;
/** That subtask while it is open: left untouched, it is discarded. */
let fresh: string | null = null;

/**
 * Opens a subtask just added from its parent's pane as a new task, as the board opens one: in
 * the full task view with its title selected to be written, and on the parent's trail so
 * leaving it goes back to the parent. The board may receive the row a render later.
 */
export function openNewSubtask(taskId: string, parentId: string) {
  added = { taskId, parentId };
  openAddedSubtask();
}

function openAddedSubtask() {
  if (!added || !canOpenTask(added.taskId)) return;
  const { taskId, parentId } = added;
  added = null;
  // Left meanwhile, the parent no longer asks for it.
  if (board.get().openTaskId !== parentId) return;
  update((state) => ({
    openTaskId: taskId,
    newTaskId: taskId,
    taskTrail: [...state.taskTrail, parentId],
  }));
  if (board.get().openTaskId === taskId) fresh = taskId;
}

/** Back, Escape and a dismissing pull: to the task this one was opened from, or the board. */
export function leaveTask() {
  update((state) => ({
    openTaskId: state.taskTrail.at(-1) ?? null,
    taskTrail: state.taskTrail.slice(0, -1),
  }));
}

export type BoardActions = {
  /** Flush device-local editor text before closing or opening another task. */
  beforeLeave?(taskId: string): boolean;
  /** Removes a task just made if it was left as it was made. */
  discard?(taskId: string): void;
  /** The new task's id. The workspace board has none: it captures through the palette. */
  create?(statusId?: string): string;
  rename(taskId: string, title: string): void;
  /** False when the move could not be queued, such as for a task purged meanwhile. */
  place(taskId: string, place: Place): boolean;
  send(taskIds: string[], statusId: string): boolean;
  /** Makes a task a subtask of another, dropped onto its card. False when it cannot. */
  nest?(taskId: string, parentId: string): boolean;
  /**
   * Makes a subtask a task of its own, dragged out of its parent: at a place, or at the top of
   * its priority in a status. False when it cannot.
   */
  promote?(taskId: string, to: Place | { statusId: string }): boolean;
};

type Received = [
  data: BoardData,
  actions: BoardActions,
  awaitingTasks: boolean,
  catchingUp: boolean,
];
/** The data last given to the board, to fall back on when a move cannot be queued. */
let received: Received | null = null;
/** While a card is held, sync waits here so the column does not change under it. */
let held = false;
let waiting: Received | null = null;

/** Sync replaces data only: open panes, filters and underlays remain device UI state. */
export function receiveBoard(
  data: BoardData,
  actions: BoardActions,
  awaitingTasks = false,
  catchingUp = false,
) {
  received = [data, actions, awaitingTasks, catchingUp];
  if (held && board.get().actions !== null && board.get().projectId === data.project.id) {
    waiting = received;
    return;
  }
  const before = board.get();
  if (before.projectId !== data.project.id || before.actions === null) {
    added = null;
    fresh = null;
    unfolding = null;
    const initial = initialBoard([data]);
    // The side rails are how the device lays boards out, not one project's view, so another
    // board keeps them as they were; only the first board of a load starts from the width.
    const rails =
      before.actions === null
        ? {}
        : { backlog: before.backlog, closed: before.closed, railBeforeFull: before.railBeforeFull };
    board.set({
      ...initial,
      ...rails,
      filter: { ...initial.filter, projectIds: storedScope(data) },
      actions,
      awaitingTasks,
      catchingUp,
    });
  } else {
    const exists = (id: string) => data.tasks.some((task) => task.id === id);
    const canOpen = (id: string) => canOpenTask(id, data);
    const open = before.openTaskId && canOpen(before.openTaskId) ? before.openTaskId : null;
    update({
      boards: [data],
      actions,
      awaitingTasks,
      catchingUp,
      openTaskId: open,
      taskTrail: open ? before.taskTrail.filter(canOpen) : [],
      expanded: before.expanded.filter(exists),
      selection: before.selection.filter(exists),
      // Projects that sync, go or come back join or leave the chosen ones as they do.
      ...(data.project.members && !sameIds(storedScope(data), before.filter.projectIds)
        ? { filter: { ...before.filter, projectIds: storedScope(data) } }
        : {}),
      // A card carried from the keyboard that another device trashed or purged is dropped.
      ...(before.carrying && !exists(before.carrying.taskId)
        ? { carrying: null, announcement: 'The carried task was removed on another device.' }
        : {}),
    });
    if (
      unfolding !== null &&
      board.get().openTaskId === unfolding &&
      expandColumnOf(board.get(), unfolding)
    )
      unfolding = null;
    openAddedSubtask();
  }
}

/**
 * Holds incoming sync while a card is held: rows that arrive would reorder the column under
 * it, move the gap and could take the card itself away (ADR 0008).
 */
export function holdBoard() {
  held = true;
}

/**
 * Lets the held sync in, and returns which of the held cards can still be moved: those no
 * other device moved in the meantime. The others stay where the server put them.
 */
export function releaseBoard(taskIds: string[]): string[] {
  const seen = current().tasks;
  held = false;
  const next = waiting;
  waiting = null;
  if (next) receiveBoard(...next);
  const live = current().tasks;
  return taskIds.filter((id) => {
    const before = seen.find((task) => task.id === id);
    return (
      before &&
      !movedElsewhere(
        before,
        live.find((task) => task.id === id),
      )
    );
  });
}

/** A task opens when the board shows it, or keeps it (trashed) for restoring. */
export function canOpenTask(id: string, data: BoardData = shown(board.get())) {
  return (
    data.tasks.some((task) => task.id === id) ||
    (data.hiddenTasks?.some((task) => task.id === id) ?? false)
  );
}

function shown(state: BoardState): BoardData {
  return state.boards.find((item) => item.project.id === state.projectId) ?? state.boards[0]!;
}

const presented = new WeakMap<BoardState, BoardData>();

board.subscribe(settleAutoFolds);

/** The board as shown: a card carried from the keyboard appears where it is being carried. */
export function current(state: BoardState = board.get()): BoardData {
  const data = shown(state);
  const carrying = state.carrying;
  if (!carrying) return data;
  let result = presented.get(state);
  if (!result) {
    result = {
      ...data,
      tasks: data.tasks.map((task) => (task.id === carrying.taskId ? carrying.preview : task)),
    };
    presented.set(state, result);
  }
  return result;
}

/** The board as synced, without a carried card's preview. */
export function syncedTasks(state: BoardState = board.get()) {
  return shown(state).tasks;
}

function setTasks(tasks: Task[]) {
  update((state) => ({
    boards: state.boards.map((item) =>
      item.project.id === state.projectId ? { ...item, tasks } : item,
    ),
  }));
}

export function selectProject(projectId: string) {
  update({
    projectId,
    filter: EMPTY_FILTER,
    sort: 'priority',
    backlogFilter: null,
    closedFilter: null,
    selection: [],
    openTaskId: null,
    taskTrail: [],
    carrying: null,
  });
}

/**
 * Lists are where cards can be placed: one per active status, plus the backlog gallery.
 * The closed zone is ordered by time, so cards are sent to it, never placed in it.
 */
export type ListId =
  | 'backlog'
  | 'closed'
  | `status:${string}`
  | `category:${Category}`
  | LaneTarget;

export function listStatusId(listId: ListId) {
  return listId.startsWith('status:') ? listId.slice('status:'.length) : undefined;
}

/** Within a priority, closed work reads newest first; the workspace board bands it so. */
function compareBanded(a: Task, b: Task) {
  return a.priority - b.priority || compareClosed(a, b);
}

function statusIdsIn(project: Project, categories: Category[], filter: string | null) {
  return project.statuses
    .filter((status) => categories.includes(status.category))
    .filter((status) => filter === null || status.id === filter)
    .map((status) => status.id);
}

/** The tasks the filter leaves on the board, or null when it shows them all. */
export function visibleIds(state: BoardState) {
  return matchingIds(current(state), state.filter, state.subtasksAsCards);
}

/**
 * The board is sorted by size or time: within a column, cards keep no manual order, so they
 * are sent rather than placed (ADR 0008).
 */
export function sortedByField(state: BoardState) {
  return state.sort !== 'priority';
}

/**
 * A list's cards in the bands a column draws: one per priority with cards in it, or a single
 * unlabelled run (`priority: null`) while the board is sorted by a field.
 */
export function bandsOf(
  state: BoardState,
  tasks: Task[],
): { priority: Priority | null; tasks: Task[] }[] {
  if (sortedByField(state)) return tasks.length > 0 ? [{ priority: null, tasks }] : [];
  return groupByPriority(tasks).filter((band) => band.tasks.length > 0);
}

/** The cards a list shows, in order. */
export function listTasks(state: BoardState, listId: ListId): Task[] {
  const data = current(state);
  const { project, tasks } = data;
  const lane = targetLane(listId);
  const category = targetCategory(listId) ?? lane?.category ?? null;
  const statusIds =
    listId === 'backlog'
      ? statusIdsIn(project, ['backlog'], state.backlogFilter)
      : listId === 'closed'
        ? statusIdsIn(project, ['done', 'cancelled'], state.closedFilter)
        : lane
          ? project.statuses
              .filter((status) => statusLane(project, status.id) === listId)
              .map((status) => status.id)
          : category
            ? statusIdsIn(project, [category], null)
            : [listStatusId(listId)];
  const visible = visibleIds(state);
  const order = sortOrder(state.sort);
  const banded = category !== null && isClosed(category);
  // The closed zone reads by when work was closed, whatever the columns are sorted by.
  const compare =
    listId === 'closed'
      ? compareClosed
      : order
        ? (a: Task, b: Task) =>
            compareByField(order.field, order.direction)(
              a,
              b,
              banded ? compareBanded : compareTasks,
            )
        : banded
          ? compareBanded
          : compareTasks;
  return tasks
    .filter((task) => statusIds.includes(task.statusId))
    .filter((task) => isCard(data, task, state.subtasksAsCards))
    .filter((task) => visible === null || visible.has(task.id))
    .sort(compare);
}

/**
 * Every card the board shows, column by column in its order: what a phone's search lists
 * while filters narrow the board and no words are typed. The backlog's and closed zone's own
 * status choices are left out, as they only scope what those zones draw.
 */
export function shownTasks(state: BoardState): Task[] {
  const { project } = current(state);
  const lists: ListId[] = project.members
    ? workspaceLanes(project, state.filter.projectIds).map((lane) => lane.id)
    : project.statuses.map((status) => `status:${status.id}` as const);
  return lists.flatMap((list) => listTasks(state, list));
}

/**
 * The cards in a status, or in every status of a category target or lane, as the filter
 * leaves them.
 */
export function countIn(state: BoardState, statusId: string) {
  const category = targetCategory(statusId);
  if (category) return listTasks(state, `category:${category}`).length;
  if (targetLane(statusId)) return listTasks(state, statusId as LaneTarget).length;
  const visible = visibleIds(state);
  const data = current(state);
  return data.tasks.filter(
    (task) =>
      task.statusId === statusId &&
      isCard(data, task, state.subtasksAsCards) &&
      (visible === null || visible.has(task.id)),
  ).length;
}

/** Narrows the board. Choosing tags or Untagged takes the other away, as in Catch. */
export function setFilter(change: Partial<BoardFilter>) {
  const apply = () => {
    update((state) => ({ filter: { ...state.filter, ...change } }));
    if (change.projectIds) keepScope(board.get(), change.projectIds);
  };
  if (change.projectIds) changeScope(change.projectIds, apply);
  else apply();
}

/** Whether the workspace board shows these projects as one project's board (`alignedBoard`). */
function alignedScope(project: Project, projectIds: readonly string[]) {
  return workspaceLanes(project, projectIds).every((lane) => targetLane(lane.id) !== null);
}

/**
 * Changes the workspace board's projects, cross-fading when the change swaps its layout: the
 * projects come to share every status, or stop sharing them.
 */
function changeScope(projectIds: readonly string[], change: () => void) {
  const state = board.get();
  const { project } = current(state);
  if (
    project.members !== undefined &&
    alignedScope(project, state.filter.projectIds) !== alignedScope(project, projectIds)
  )
    crossFadeLayout(change, isDesktop());
  else change();
}

/** Adds a project to the workspace board's filter, or takes it away. */
export function toggleProjectFilter(projectId: string) {
  const { projectIds } = board.get().filter;
  setFilter({
    projectIds: projectIds.includes(projectId)
      ? projectIds.filter((id) => id !== projectId)
      : [...projectIds, projectId],
  });
}

export function setSort(sort: BoardSort) {
  update({ sort });
}

/** Shows every card again in the board's own order, of every project. */
export function clearFilters() {
  changeScope([], () => {
    update({ filter: EMPTY_FILTER, sort: 'priority' });
    keepScope(board.get(), []);
  });
}

/** Search or a filter narrows the board, or a sort reorders it. */
export function narrowed(state: BoardState) {
  return isFiltering(state.filter) || state.sort !== 'priority';
}

/** How many active search criteria currently narrow or reorder the board. */
export function activeFilterCount(state: BoardState) {
  return (
    chosenFilters(state.filter) +
    Number(state.sort !== 'priority') +
    Number(state.filter.query.trim() !== '')
  );
}

/** Opens the desktop search bar over the board and puts the caret in it. */
export function openSearch() {
  if (!board.get().searching) update({ searching: true });
  focusSearch();
}

export function focusSearch() {
  requestAnimationFrame(() => {
    const input = document.querySelector<HTMLInputElement>('[data-board-search-input]');
    input?.focus({ preventScroll: true });
    input?.select();
  });
}

/** Hides the desktop search without clearing its query, filters or sort. */
export function collapseSearch() {
  if (board.get().searching) update({ searching: false });
}

/**
 * Closes the bar, and with it the search, its filters and the sort. The workspace board's
 * projects stay chosen: they are the board's view, kept on the device, not a passing search.
 */
export function closeSearch() {
  update((state) => ({
    searching: false,
    filter: { ...EMPTY_FILTER, projectIds: state.filter.projectIds },
    sort: 'priority',
  }));
}

/**
 * Where a card lands at `index` in a priority zone of a list, among the cards shown there.
 * Worked out from what the person sees, so while a card is held it reads the held board.
 */
export function placeInList(
  taskId: string,
  listId: ListId,
  priority: Priority,
  index: number,
): Place | null {
  const state = board.get();
  // Sorted by a field, the cards beside a place are not its neighbours in manual order, and a
  // position between them could fall anywhere, or be no position at all (ADR 0008).
  if (sortedByField(state)) return null;
  // A carried card is placed as it was picked up, so carrying it back to where it started
  // finds its own position again rather than a new one beside it.
  const task =
    state.carrying?.taskId === taskId
      ? state.carrying.seen
      : current(state).tasks.find((item) => item.id === taskId);
  if (!task) return null;
  const peers = listTasks(state, listId).filter((item) => item.priority === priority);
  return placementPlace(task, { statusId: listStatusId(listId), priority, index, peers });
}

/** Falls back to the synced data when a move could not be queued. */
function revert() {
  if (received) receiveBoard(...received);
}

/**
 * Moves a task to a place in one write (ADR 0008). The board shows it there at once, so a
 * landing card finds its place before sync brings the row back.
 */
export function moveToPlace(taskId: string, place: Place) {
  const { project } = current();
  const tasks = syncedTasks();
  const task = tasks.find((item) => item.id === taskId);
  if (!task) return;
  // A subtask's position orders it among its parent's subtasks; a column does not change it.
  const to = task.parentId === null ? place : { ...place, position: task.position };
  const { statusId, priority, position } = task;
  if (to.statusId === statusId && to.priority === priority && to.position === position) return;
  setTasks(tasks.map((item) => (item.id === taskId ? moveTo(project, item, to) : item)));
  if (board.get().actions?.place(taskId, to) === false) revert();
}

export function sendTasks(taskIds: string[], target: string) {
  const { project } = current();
  let tasks = syncedTasks();
  const sends = resolveSend(project, tasks, taskIds, target).flatMap(({ statusId, taskIds }) => {
    // A card already in the status stays where it is.
    const moving = taskIds.filter(
      (id) => tasks.find((task) => task.id === id)?.statusId !== statusId,
    );
    if (moving.length === 0) return [];
    tasks = sendToStatus(project, tasks, moving, statusId);
    return [{ statusId, moving }];
  });
  if (sends.length === 0) return;
  setTasks(tasks);
  const actions = board.get().actions;
  if (actions && !sends.every(({ statusId, moving }) => actions.send(moving, statusId))) revert();
}

/**
 * Where a subtask dragged out of its parent lands at `index` in a list's priority zone, as a
 * task of its own. A category's list keeps the subtask's status when that status is in it;
 * a list with no single status otherwise takes nothing. Null when it cannot be placed there.
 */
export function promotionPlace(
  taskId: string,
  listId: ListId,
  priority: Priority,
  index: number,
): Place | null {
  const state = board.get();
  const { project, tasks } = current(state);
  const task = tasks.find((item) => item.id === taskId);
  if (!task || task.parentId === null) return null;
  const category = targetCategory(listId);
  const statusId =
    listStatusId(listId) ??
    ((category !== null && statusById(project, task.statusId)?.category === category) ||
    (targetLane(listId) !== null && statusLane(project, task.statusId) === listId)
      ? task.statusId
      : undefined);
  if (statusId === undefined) return null;
  if (sortedByField(state)) {
    const position = positionAtTopOf(tasks, statusId, priority);
    return { statusId, priority, position };
  }
  const peers = listTasks(state, listId).filter((item) => item.priority === priority);
  const at = Math.max(0, Math.min(index, peers.length));
  return {
    statusId,
    priority,
    position: positionBetween(peers[at - 1]?.position ?? null, peers[at]?.position ?? null),
  };
}

function positionAtTopOf(tasks: Task[], statusId: string, priority: Priority) {
  const first = tasks
    .filter(
      (item) => item.statusId === statusId && item.priority === priority && item.parentId === null,
    )
    .sort(compareTasks)[0];
  return positionBetween(null, first?.position ?? null);
}

/** Makes a subtask a task of its own at `place`, shown there at once, as a drop does. */
export function promoteToPlace(taskId: string, place: Place) {
  const { project } = current();
  const tasks = syncedTasks();
  const task = tasks.find((item) => item.id === taskId);
  if (!task || task.parentId === null) return;
  setTasks(
    tasks.map((item) =>
      item.id === taskId ? moveTo(project, { ...item, parentId: null }, place) : item,
    ),
  );
  const actions = board.get().actions;
  if (actions && actions.promote?.(taskId, place) !== true) revert();
}

/** Makes a subtask a task of its own in a status, at the top of its priority. */
export function promoteToStatus(taskId: string, statusId: string) {
  const { project } = current();
  const tasks = syncedTasks();
  const task = tasks.find((item) => item.id === taskId);
  if (!task || task.parentId === null) return;
  const place = {
    statusId,
    priority: task.priority,
    position: positionAtTopOf(tasks, statusId, task.priority),
  };
  setTasks(
    tasks.map((item) =>
      item.id === taskId ? moveTo(project, { ...item, parentId: null }, place) : item,
    ),
  );
  const actions = board.get().actions;
  if (actions && actions.promote?.(taskId, { statusId }) !== true) revert();
}

/**
 * Makes a task a subtask of the card it was dropped on. It joins the end of that card's
 * subtasks and keeps its status and priority.
 */
export function nestUnder(taskId: string, parentId: string) {
  const data = current();
  if (!canNest(data, taskId, parentId)) return false;
  const tasks = syncedTasks();
  const last = subtasksOf(tasks, parentId).at(-1);
  setTasks(
    tasks.map((item) =>
      item.id === taskId
        ? { ...item, parentId, position: positionBetween(last?.position ?? null, null) }
        : item,
    ),
  );
  const actions = board.get().actions;
  if (actions && actions.nest?.(taskId, parentId) !== true) {
    revert();
    return false;
  }
  return true;
}

export function setSubtaskStatus(taskId: string, statusId: string) {
  sendTasks([taskId], statusId);
}

/**
 * A new task at the top of the default priority in a status: by default the backlog's
 * default status, as the spec has it, or the column it was made from.
 */
export function createTask(statusId?: string) {
  const actions = board.get().actions;
  if (actions) {
    if (!actions.create) return;
    const id = actions.create(statusId);
    update({
      openTaskId: id,
      newTaskId: id,
      ...(statusId === undefined ? { backlogFilter: null } : {}),
    });
    return;
  }
  const { project, tasks } = current();
  const status =
    project.statuses.find((item) => item.id === statusId) ??
    project.statuses.find((item) => item.category === 'backlog' && item.isDefault);
  if (!status) return;
  const peers = tasks
    .filter((task) => task.statusId === status.id && task.priority === DEFAULT_PRIORITY)
    .sort(compareTasks);
  const number = Math.max(0, ...tasks.map((task) => task.number ?? 0)) + 1;
  const task: Task = {
    id: `${project.id}:task-${number}`,
    number,
    title: 'New task',
    statusId: status.id,
    priority: DEFAULT_PRIORITY,
    size: null,
    position: positionBetween(null, peers[0]?.position ?? null),
    primaryTagId: null,
    secondaryTagIds: [],
    parentId: null,
    closedAt: null,
  };
  setTasks([...tasks, task]);
  update({ openTaskId: task.id, newTaskId: task.id });
}

export function renameTask(taskId: string, title: string) {
  if (board.get().actions) return board.get().actions!.rename(taskId, title);
  const { tasks } = current();
  setTasks(tasks.map((task) => (task.id === taskId ? { ...task, title } : task)));
}

/** A card carried from the keyboard is shown at `preview` until it is set down. */
export function carryTo(preview: Task) {
  update((state) => (state.carrying ? { carrying: { ...state.carrying, preview } } : {}));
}

export function startCarrying(taskId: string) {
  const task = syncedTasks().find((item) => item.id === taskId);
  if (task) update({ carrying: { taskId, seen: task, preview: task } });
  return Boolean(task);
}

/**
 * Sets a carried card down: one write for where it ended up, unless another device moved it
 * while it was carried. Returns whether it moved.
 */
export function finishCarrying(): 'moved' | 'unchanged' | 'refused' | null {
  const carrying = board.get().carrying;
  if (!carrying) return null;
  const live = syncedTasks().find((task) => task.id === carrying.taskId);
  const place = placeOf(carrying.preview);
  const unchanged =
    live !== undefined &&
    place.statusId === live.statusId &&
    place.priority === live.priority &&
    place.position === live.position;
  if (movedElsewhere(carrying.seen, live)) {
    update({ carrying: null });
    return 'refused';
  }
  // Set down in a column its carry opened, the card fills it: it stays open.
  if (!unchanged && carryOpened?.columnId === carriedColumn(board.get())) carryOpened = null;
  if (!unchanged) moveToPlace(carrying.taskId, place);
  update({ carrying: null });
  return unchanged ? 'unchanged' : 'moved';
}

export function toggleSelected(taskId: string) {
  update((state) => ({
    selection: state.selection.includes(taskId)
      ? state.selection.filter((id) => id !== taskId)
      : [...state.selection, taskId],
  }));
}

export function toggleExpanded(taskId: string) {
  update((state) => ({
    expanded: state.expanded.includes(taskId)
      ? state.expanded.filter((id) => id !== taskId)
      : [...state.expanded, taskId],
  }));
}

/**
 * Transitions a desktop side rail (`backlog` or `closed`) between strip, panel and full gallery.
 * Entering a full gallery remembers whether the rail came from a strip or a panel so Escape can
 * restore it, and steps the opposite rail back to its strip.
 */
export function setZoneView(zone: keyof RailWidths, next: ZoneState) {
  const other: keyof RailWidths = zone === 'backlog' ? 'closed' : 'backlog';
  update((before) => ({
    [zone]: next,
    ...(next === 'full' ? { [other]: 'strip' } : {}),
    ...(next === 'full' && before[zone] !== 'full'
      ? { railBeforeFull: { ...before.railBeforeFull, [zone]: before[zone] } }
      : {}),
  }));
}

/** Shows a strip open over the columns for a glance, without opening its rail. */
export function peekRail(zone: keyof RailWidths) {
  update((state) => (state[zone] === 'strip' && state.railPeek !== zone ? { railPeek: zone } : {}));
}

/** Takes a peeked rail back to its strip. */
export function endRailPeek(zone: keyof RailWidths) {
  update((state) => (state.railPeek === zone ? { railPeek: null } : {}));
}

/** Whether `zone` is showing open over the columns for a glance. */
export function isPeeking(
  state: Pick<BoardState, 'railPeek' | 'backlog' | 'closed'>,
  zone: keyof RailWidths,
) {
  return state.railPeek === zone && state[zone] === 'strip';
}

/**
 * Collapses a rail's full gallery back to the state it was in before entering full view
 * (`'panel'` or `'strip'`). Returns the restored state, or null when the rail is not full.
 */
export function collapseZoneGallery(zone: keyof RailWidths): CollapsedZoneState | null {
  const before = board.get();
  if (before[zone] !== 'full') return null;
  const target = before.railBeforeFull[zone];
  update({ [zone]: target });
  return target;
}

/** Opens whichever zone holds a status, so a card sent there from the keyboard stays in view. */
export function revealStatus(statusId: string) {
  const status = current().project.statuses.find((item) => item.id === statusId);
  if (!status) return;
  const carried = board.get().carrying?.taskId;
  if (carried) {
    const column = carriedColumn(board.get());
    leaveCarryOpened(column);
    const opening = column !== null && isDesktop() && foldedWhileEmpty(board.get(), column);
    expandColumnOf(board.get(), carried);
    if (opening) carryOpened = { boardId: current().project.id, columnId: column };
  }
  if (status.category === 'backlog') {
    update((state) => ({
      backlog: state.backlog === 'strip' ? 'panel' : state.backlog,
      backlogFilter: null,
    }));
  } else if (isClosed(status.category)) {
    update((state) => ({
      closed: state.closed === 'strip' ? 'panel' : state.closed,
      closedFilter: null,
    }));
  }
}

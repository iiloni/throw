import { drawerTravel } from '@/components/Drawer/travel';
import { createStore } from '@/lib/store';

export type TaskRect = {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
  /** Whether the card shows its status, so the face that flies to it matches. */
  showStatus: boolean;
  /** Whether that status is a control (a subtask's, in its parent), shaped as a button is. */
  statusControl: boolean;
  /** Whether the card names its parent in its footer, as a subtask card on the board does. */
  parentMark: boolean;
  /**
   * A row that stands for the task without being its card, such as a related task in the pane:
   * the screen dissolves out of and back into it rather than wearing a card's face.
   */
  row: boolean;
  /**
   * A row with a face of its own that stands where the task's card would, such as an Activity
   * card (`data-task-blend`): the screen wears a copy of it (`blendFace`) as a card's screen
   * wears the card's face, so it lands on the row's own colours and content.
   */
  blend: boolean;
  /** The row's own fill, which a blended row's screen turns to as it lands. */
  fill: string;
  /**
   * The card's own border colour, shadow and lift over its fill, which the screen wears as it
   * lands so the card shown in its place changes nothing, such as a subtask card raised off its
   * parent's tint.
   */
  edge: { border: string; shadow: string; raise: string };
  /** The exact DOM node the task grew out of, so closing lands back in it when several exist. */
  element: HTMLElement;
};
const origins = new Map<string, TaskRect>();
// Origins recorded for a task before the board opens it, such as quick capture's card.
const presets = new Map<string, TaskRect>();
const hidden = createStore<ReadonlySet<string>>(new Set());
// Hidden cards whose task is about to land back in them.
const landing = createStore<ReadonlySet<string>>(new Set());
// Task surfaces on screen, counting one still closing after its task has left the board.
const surfaces = createStore(0);

/** Whether an origin card or row is mounted and at least partly inside the viewport. */
export function isVisibleOrigin(card: HTMLElement): boolean {
  if (!card.isConnected) return false;
  const box = card.getBoundingClientRect();
  if (card.dataset.taskOrigin !== undefined && !isShownRow(card, box)) return false;
  const top = box.top + drawerTravel(card);
  return !(
    !box.width ||
    !box.height ||
    top + box.height <= 0 ||
    top >= innerHeight ||
    box.right <= 0 ||
    box.left >= innerWidth
  );
}

/**
 * Whether a row is drawn where it stands. A card is hidden on purpose while its task is out of
 * it and still counts; a row never is, so one under a hidden parent card, or in a subtask list
 * that is folded or still folding over it, is not somewhere a task can grow from or land in.
 */
function isShownRow(row: HTMLElement, box: DOMRect) {
  if (row.checkVisibility?.({ visibilityProperty: true }) === false) return false;
  const list = row.closest<HTMLElement>('[data-subtask-list]');
  if (!list) return true;
  if (!list.hasAttribute('data-expanded')) return false;
  const shown = list.getBoundingClientRect();
  return Math.min(box.bottom, shown.bottom) - Math.max(box.top, shown.top) > 0;
}

/**
 * The card a task leaves from or lands in. Prefer a subtask card or a relation row
 * (`data-task-origin`) in the open pane over a second copy on the board behind it. A card in a
 * drawer that is still rising counts where the drawer will rest, so a task closing into the
 * reopening backlog finds its card.
 */
export function findTaskCard(
  taskId: string,
  kind: 'any' | 'card' | 'row' = 'any',
): HTMLElement | null {
  const selector =
    kind === 'card'
      ? '[data-card-id]:not([data-overlay])'
      : kind === 'row'
        ? '[data-task-origin]'
        : '[data-card-id]:not([data-overlay]), [data-task-origin]';
  const cards = document.querySelectorAll<HTMLElement>(selector);
  for (const card of Array.from(cards).reverse()) {
    if ((card.dataset.cardId ?? card.dataset.taskOrigin) !== taskId) continue;
    if (!isVisibleOrigin(card)) continue;
    return card;
  }
  return null;
}

/** Where a card is on screen now. */
export function taskCardRect(card: HTMLElement): TaskRect {
  const box = card.getBoundingClientRect();
  const style = getComputedStyle(card);
  return {
    x: box.left,
    y: box.top,
    width: box.width,
    height: box.height,
    radius: Number.parseFloat(style.borderTopLeftRadius) || 16,
    showStatus: card.dataset.showStatus !== undefined,
    statusControl: card.dataset.statusControl !== undefined,
    parentMark: card.querySelector('[data-parent-mark]') !== null,
    row: card.dataset.taskOrigin !== undefined,
    blend: card.dataset.taskOrigin !== undefined && card.dataset.taskBlend !== undefined,
    fill: style.backgroundColor,
    edge: { border: style.borderTopColor, shadow: style.boxShadow, raise: style.backgroundImage },
    element: card,
  };
}

// Hooks that find the row itself, which its copy must not answer to. What marks its content
// (a quote, an item) stays, so what looks past a row's content looks past its copy's too.
const FACE_HOOK =
  /^(id|aria-describedby|aria-labelledby|data-task-.+|data-card-id|data-activity-(row|card|card-key))$/;

/**
 * A still copy of a blended row (`TaskRect.blend`) for the screen to wear: its colours and
 * content as drawn, without the ids and hooks that find the row itself.
 */
export function blendFace(row: HTMLElement): HTMLElement {
  const face = row.cloneNode(true) as HTMLElement;
  for (const node of [face, ...face.querySelectorAll('*')])
    for (const name of node.getAttributeNames())
      if (FACE_HOOK.test(name)) node.removeAttribute(name);
  face.style.margin = '0';
  face.style.width = '100%';
  return face;
}

export function measureTaskCard(taskId: string): TaskRect | null {
  const card = findTaskCard(taskId);
  return card && taskCardRect(card);
}

/**
 * Grows the task's screen out of `element` when the board next opens it, as Catch's editor
 * grows out of the quick-note window: the surface is not the task's card, and the card it
 * would otherwise find has only just been made.
 */
export function presetTaskOrigin(taskId: string, element: HTMLElement) {
  presets.set(taskId, {
    ...taskCardRect(element),
    showStatus: false,
    statusControl: false,
    parentMark: false,
  });
}

export function rememberTaskOrigin(taskId: string, element?: HTMLElement | null) {
  const preset = presets.get(taskId);
  presets.delete(taskId);
  if (preset && !element) {
    origins.set(taskId, preset);
    return;
  }
  const target = element && isVisibleOrigin(element) ? element : findTaskCard(taskId);
  const rect = target && taskCardRect(target);
  if (rect) origins.set(taskId, rect);
}

export function takeTaskOrigin(taskId: string) {
  const rect = origins.get(taskId) ?? null;
  origins.delete(taskId);
  return rect;
}

export function setTaskCardHidden(taskId: string, value: boolean) {
  const next = new Set(hidden.get());
  if (value) next.add(taskId);
  else next.delete(taskId);
  hidden.set(next);
  if (landing.get().has(taskId)) {
    const settled = new Set(landing.get());
    settled.delete(taskId);
    landing.set(settled);
  }
}

/**
 * As Catch's `landCard`: marks a hidden card as moments from being shown, so its subtask
 * underlay can slide out from behind it while the task settles into it.
 */
export function landTaskCard(taskId: string) {
  if (!hidden.get().has(taskId)) return;
  landing.set(new Set(landing.get()).add(taskId));
}

export function useTaskCardLanding(taskId: string) {
  return landing.use().has(taskId);
}

/** Whether a task screen is open from the card, or landing in it, outside React. */
export function isTaskCardHidden(taskId: string) {
  return hidden.get().has(taskId) || landing.get().has(taskId);
}

export function useTaskCardHidden(taskId: string) {
  return hidden.use().has(taskId);
}

/** Counts a task surface as on screen while it is mounted; returns the cleanup. */
export function showTaskSurface() {
  surfaces.set(surfaces.get() + 1);
  return () => surfaces.set(surfaces.get() - 1);
}

export function useTaskSurfaceShown() {
  return surfaces.use() > 0;
}

import { motionValue } from 'motion/react';
import { Component, type RefObject } from 'react';
import { animateSteady, animateSteadySpring, curves, springs, stopSteady } from '@/lib/motion';
import { boardArriving, pageMoving } from '@/lib/pageTransition';
import { drag } from './drag';

/**
 * The board turning from its full layout into its compact one beside an open task, or back.
 * The two are different elements, so the change is drawn as a morph between them, as
 * `rearrange.tsx` draws a move: before the new layout is drawn, every card on screen is copied
 * where it stands, and each flies to its place in the new layout (`springs.smooth`). A card with
 * no place on screen there fades where it was; one that had none before fades in. The rails
 * slide off their edges and the compact dock rises from the foot (or the reverse), edge-docked
 * as panes are (`springs.pane`); only what stands behind the cards (column surfaces, headers)
 * fades, briefly, under the cards' movement, and the new headers settle in once the old ones
 * have gone. A landed card fades from its copy into itself. Reduced motion, a page transition
 * and a held card switch in place.
 *
 * Rendered as the last child of the board's half, so that it reads the new layout after the
 * layout effects of the layouts beside it.
 */
export class LayoutMorph extends Component<{
  root: RefObject<HTMLElement | null>;
  compact: boolean;
  reduced: boolean;
}> {
  private ends: (() => void)[] = [];
  private unsubscribe: (() => void) | null = null;

  override componentDidMount() {
    // A held card reads the board from the DOM: everything goes where it rests.
    this.unsubscribe = drag.subscribe(() => {
      if (drag.get()) this.finish();
    });
  }

  override getSnapshotBeforeUpdate(previous: { compact: boolean }) {
    const root = this.props.root.current;
    if (previous.compact === this.props.compact || !root) return null;
    this.finish();
    if (this.props.reduced || drag.get() || pageMoving() || boardArriving()) return null;
    return before(root);
  }

  override componentDidUpdate(_: unknown, __: unknown, was: Before | null) {
    const root = this.props.root.current;
    if (!was || !root) return;
    this.ends = morph(root, was, this.props.compact);
  }

  override componentWillUnmount() {
    this.unsubscribe?.();
    this.finish();
  }

  private finish() {
    const ends = this.ends;
    this.ends = [];
    for (const end of ends) end();
  }

  override render() {
    return null;
  }
}

type Box = { x: number; y: number; width: number; height: number };

/** What the layout going leaves to be drawn while the one coming takes over. */
type Before = {
  root: Box;
  /** Everything but the cards, rails and dock: what stands behind the cards. */
  chrome: Still;
  /** Each card on screen, by task, with a copy of it and how much of it was drawn. */
  cards: Map<string, { box: Box; cut: Cut; still: Still }>;
  /** The rails and the dock, with where each slides off to. */
  slides: { box: Box; still: Still; dx: number; dy: number; dock: boolean }[];
};

/**
 * How far in from each side of its box an element is cut off by the scrollers and rails it
 * stands in. A side nothing cuts is negative, leaving its shadow and focus ring room.
 */
type Insets = { top: number; right: number; bottom: number; left: number };

/**
 * How a card is cut off: at its `insets`, and faded out over `fades` in from each of them, as
 * its scroller fades what runs on past its ends.
 */
export type Cut = { insets: Insets; fades: Insets };

/** A scroller or clip, and how far in from each of its sides it fades what it holds. */
type Clipper = { box: Box; fades: Insets };

const NONE: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

type Still = {
  copy: HTMLElement;
  scrolls: { element: HTMLElement; top: number; left: number }[];
};

/** A piece the new layout slides in from off its edge, or the old one slides out to. */
const SLIDING = '.board-rail, [data-compact-dock]';
/**
 * What names a column, page or view. The new layout's labels wait for the old ones to fade,
 * rather than crossing them: two headers drawn over each other read as one garbled one.
 */
const LABEL = '.column-head, [data-morph-enter]';
/** Marks the morph's own layer, which nothing in it reads as the board. */
const LAYER = 'data-layout-morph';

/** Attributes a copy keeps: the ones styles read. The rest are the board's handles. */
const STYLED = new Set([
  'data-active',
  'data-color',
  'data-column-color',
  'data-content-type',
  'data-covers',
  'data-current',
  'data-dim',
  'data-disabled',
  'data-edges',
  'data-folded',
  'data-hide-scrollbars',
  'data-highlighted',
  'data-inset',
  'data-mode',
  'data-more-bottom',
  'data-more-left',
  'data-more-right',
  'data-more-top',
  'data-seam',
  'data-side',
  'data-size',
  'data-state',
  'data-sunk',
  'data-surface',
  'data-tinted',
  'data-variant',
]);

function boxOf(element: Element): Box {
  const rect = element.getBoundingClientRect();
  return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
}

function intersect(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.min(a.x + a.width, b.x + b.width) - x,
    height: Math.min(a.y + a.height, b.y + b.height) - y,
  };
}

/**
 * The half the board lays itself out in. A layout taking its resting width as the task pane
 * slides shut runs past the half's edge until the pane has gone, and what stands there is on
 * screen by the time a card reaches it.
 */
function areaOf(root: HTMLElement): Box {
  const box = boxOf(root);
  return { ...box, width: Math.max(box.width, root.scrollWidth) };
}

/** The scrollers and clips between an element and `root`, which cut off what it draws. */
function clippersOf(element: HTMLElement, root: HTMLElement) {
  const clippers: HTMLElement[] = [];
  for (let node = element.parentElement; node && node !== root; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') clippers.push(node);
  }
  return clippers;
}

function lengthOf(style: CSSStyleDeclaration, property: string) {
  return Number.parseFloat(style.getPropertyValue(property)) || 0;
}

/** How wide the board's side fade is on one side of its scroller, while it shows there. */
export function seamFade(area: HTMLElement, side: 'left' | 'right') {
  if (!area.hasAttribute(`data-more-${side}`)) return 0;
  const fade = area.querySelector(`:scope > [data-side-fade="${side}"]`);
  return fade ? boxOf(fade).width : 0;
}

/** How far a sticky rail lying over the end of the columns' scroller covers `box` from each side. */
export function railInsets(area: HTMLElement, box: Box) {
  const insets = { left: 0, right: 0 };
  const rails = area
    .closest('[data-board-row]')
    ?.querySelectorAll<HTMLElement>(':scope > .board-rail');
  const end = box.x + box.width;
  for (const rail of rails ?? []) {
    const cover = boxOf(rail);
    const coverEnd = cover.x + cover.width;
    // Only a rail drawn over that end of the scroller: one laid out beside it covers nothing.
    if (cover.width <= 0) continue;
    if (rail.dataset.side === 'start' && cover.x <= box.x + 1 && coverEnd > box.x)
      insets.left = Math.min(coverEnd - box.x, box.width);
    if (rail.dataset.side === 'end' && coverEnd >= end - 1 && cover.x < end)
      insets.right = Math.min(end - cover.x, box.width);
  }
  return insets;
}

/**
 * Where `element` cuts off what it holds, and how far in it fades it out first: a list's
 * scrolled ends (`[data-edges]` in styles.css) and the board's sides (`[data-seam]`'s side
 * fades), which end at a sticky rail's edge where one lies over the scroller.
 */
function clipperOf(element: HTMLElement): Clipper {
  const box = boxOf(element);
  const area = element.dataset.slot === 'scroll-area-viewport' ? element.parentElement : null;
  if (!area) return { box, fades: NONE };
  const fades = { ...NONE };
  if (area.hasAttribute('data-edges')) {
    const style = getComputedStyle(area);
    fades.top = lengthOf(style, '--edge-top');
    fades.bottom = lengthOf(style, '--edge-bottom');
  }
  if (!area.hasAttribute('data-seam')) return { box, fades };
  fades.left = seamFade(area, 'left');
  fades.right = seamFade(area, 'right');
  const { left, right } = railInsets(area, box);
  return { box: { ...box, x: box.x + left, width: box.width - left - right }, fades };
}

/**
 * Room left past a side of a card nothing cuts, for what it draws outside its box: its shadow
 * and focus ring.
 */
export const REACH = 32;

/**
 * `visible` less what `cover` lies over, where that is one side of it: a rail lying over the
 * end of the columns' scroller, the full height of the card's place there.
 */
function uncover(visible: Box, box: Box, cover: Box): Box {
  const right = visible.x + visible.width;
  const top = Math.max(visible.y, box.y);
  const bottom = Math.min(visible.y + visible.height, box.y + box.height);
  if (cover.y > top + 1 || cover.y + cover.height < bottom - 1) return visible;
  if (cover.x >= right || cover.x + cover.width <= visible.x) return visible;
  if (cover.x + cover.width / 2 <= visible.x + visible.width / 2) {
    const x = Math.min(Math.max(visible.x, cover.x + cover.width), right);
    return { ...visible, x, width: right - x };
  }
  return { ...visible, width: Math.max(cover.x, visible.x) - visible.x };
}

/**
 * What of `box`, and of `reach` around it, is drawn: inside `area`, every clip in `clippers`,
 * and out from under every one of `covers`.
 */
function visibleOf(box: Box, area: Box, clippers: Box[], covers: Box[], reach = 0): Box {
  let visible = intersect(
    {
      x: box.x - reach,
      y: box.y - reach,
      width: box.width + 2 * reach,
      height: box.height + 2 * reach,
    },
    area,
  );
  for (const clip of clippers) visible = intersect(visible, clip);
  for (const cover of covers) visible = uncover(visible, box, cover);
  return visible;
}

/** `visible` as insets from each side of `box`. */
export function insetsOf(box: Box, visible: Box): Insets {
  return {
    top: visible.y - box.y,
    right: box.x + box.width - (visible.x + visible.width),
    bottom: box.y + box.height - (visible.y + visible.height),
    left: visible.x - box.x,
  };
}

/**
 * How `box` is cut off: inside `area`, every one of `clippers` and out from under `covers`,
 * faded in from each side a clipper cuts it at, as that clipper fades.
 */
function cutOf(box: Box, area: Box, clippers: Clipper[], covers: Box[]): Cut {
  const visible = visibleOf(
    box,
    area,
    clippers.map((clipper) => clipper.box),
    covers,
    REACH,
  );
  const insets = insetsOf(box, visible);
  const fade = (side: keyof Insets, edgeOf: (clip: Box) => number, edge: number) =>
    insets[side] <= 0.5 - REACH
      ? 0
      : Math.max(
          0,
          ...clippers
            .filter((clipper) => Math.abs(edgeOf(clipper.box) - edge) < 1)
            .map((clipper) => clipper.fades[side]),
        );
  return {
    insets,
    fades: {
      top: fade('top', (clip) => clip.y, visible.y),
      right: fade('right', (clip) => clip.x + clip.width, visible.x + visible.width),
      bottom: fade('bottom', (clip) => clip.y + clip.height, visible.y + visible.height),
      left: fade('left', (clip) => clip.x, visible.x),
    },
  };
}

/** The insets `t` of the way from `from` to `to`. */
export function blendInsets(from: Insets, to: Insets, t: number): Insets {
  return {
    top: from.top + (to.top - from.top) * t,
    right: from.right + (to.right - from.right) * t,
    bottom: from.bottom + (to.bottom - from.bottom) * t,
    left: from.left + (to.left - from.left) * t,
  };
}

/**
 * A copy's clip. Its sides are flat, as its scroller's are; where nothing cuts the card, its
 * own rounding stands inside the clip untouched.
 */
export function clipPathOf({ top, right, bottom, left }: Insets) {
  return `inset(${top}px ${right}px ${bottom}px ${left}px)`;
}

/** The cut `t` of the way from `from` to `to`. */
export function blendCut(from: Cut, to: Cut, t: number): Cut {
  return {
    insets: blendInsets(from.insets, to.insets, t),
    fades: blendInsets(from.fades, to.fades, t),
  };
}

/**
 * A copy's fade at the sides it is cut at, as its scroller draws it there, or none. Laid over
 * its box and the reach around it, which its clip bounds.
 */
export function maskOf({ insets, fades }: Cut) {
  if (!fades.top && !fades.right && !fades.bottom && !fades.left) return 'none';
  const at = (side: keyof Insets) => REACH + insets[side];
  const across = (from: keyof Insets, to: keyof Insets, direction: string) =>
    `linear-gradient(${direction}, #0000 ${at(from)}px, #000 ${at(from) + fades[from]}px, #000 calc(100% - ${at(to) + fades[to]}px), #0000 calc(100% - ${at(to)}px))`;
  return `${across('top', 'bottom', 'to bottom')}, ${across('left', 'right', 'to right')}`;
}

/** Draws a copy cut off as `cut` has it: clipped at its insets and faded in from them. */
function cutCopy(copy: HTMLElement, cut: Cut) {
  copy.style.clipPath = clipPathOf(cut.insets);
  copy.style.maskImage = maskOf(cut);
}

/** Lays a copy's mask over its box and the reach around it, where its shadow draws. */
function maskReach(copy: HTMLElement) {
  copy.style.setProperty('mask-size', `calc(100% + ${2 * REACH}px) calc(100% + ${2 * REACH}px)`);
  copy.style.setProperty('mask-position', `${-REACH}px ${-REACH}px`);
  copy.style.setProperty('mask-repeat', 'no-repeat');
  copy.style.setProperty('mask-clip', 'no-clip');
  copy.style.setProperty('mask-composite', 'intersect');
}

/** Whether a box is drawn on screen, by enough to be followed there. */
function seen(visible: Box) {
  return visible.width >= 8 && visible.height >= 8;
}

/**
 * Where an element is, and what of it is drawn: inside every scroller and clip between it and
 * `root`, and out from under `covers`.
 */
function sight(element: HTMLElement, root: HTMLElement, area: Box, covers: HTMLElement[] = []) {
  const box = boxOf(element);
  const clippers = clippersOf(element, root).map(clipperOf);
  const over = covers.filter((cover) => !cover.contains(element)).map(boxOf);
  return {
    box,
    shown: seen(
      visibleOf(
        box,
        area,
        clippers.map((clipper) => clipper.box),
        over,
      ),
    ),
    cut: cutOf(box, area, clippers, over),
  };
}

/** Whether an element is drawn on screen: inside every scroller and clip between it and `root`. */
function shown(element: HTMLElement, root: HTMLElement) {
  return sight(element, root, areaOf(root)).shown;
}

/** Each task's card under `root`, by the place its list or gallery gives it. */
function cardsIn(root: HTMLElement) {
  const cards = new Map<string, HTMLElement>();
  const taken = new Set<HTMLElement>();
  for (const card of root.querySelectorAll<HTMLElement>('[data-card-id]:not([data-overlay])')) {
    const key = card.dataset.cardId;
    if (!key || cards.has(key) || card.closest(`[${LAYER}]`)) continue;
    const place =
      card.closest<HTMLElement>('[data-rearrange-card], [data-layout] [data-slot]') ?? card;
    // A subtask's card inside its parent's place goes with it.
    if (taken.has(place) || !root.contains(place)) continue;
    taken.add(place);
    cards.set(key, place);
  }
  return cards;
}

/**
 * A still copy of `element`: nothing in it can be found, focused or dropped on. What `hide`
 * picks out inside it is copied as an empty space as tall as it, kept for the layout around
 * it: the cards, which are copied on their own.
 */
function stillOf(element: HTMLElement, hide: (original: HTMLElement) => boolean = () => false) {
  const scrolls: Still['scrolls'] = [];
  const copy = (original: Element, top: boolean): Element => {
    const twin = original.cloneNode(false) as Element;
    for (const { name } of [...twin.attributes])
      if (name === 'id' || (name.startsWith('data-') && !STYLED.has(name)))
        twin.removeAttribute(name);
    if (original instanceof HTMLElement && twin instanceof HTMLElement) {
      if (!top && hide(original)) {
        twin.style.visibility = 'hidden';
        twin.style.boxSizing = 'border-box';
        twin.style.height = `${original.offsetHeight}px`;
        return twin;
      }
      if (original.scrollTop || original.scrollLeft)
        scrolls.push({ element: twin, top: original.scrollTop, left: original.scrollLeft });
    }
    for (const child of original.childNodes)
      twin.appendChild(child instanceof Element ? copy(child, false) : child.cloneNode());
    return twin;
  };
  return { copy: copy(element, true) as HTMLElement, scrolls };
}

function before(root: HTMLElement): Before {
  const box = boxOf(root);
  const places = cardsIn(root);
  const all = new Set(places.values());
  const sliding = [...root.querySelectorAll<HTMLElement>(SLIDING)];
  const behind = (element: HTMLElement) => all.has(element) || sliding.includes(element);

  const frame = document.createElement('div');
  frame.className = root.className;
  const scrolls: Still['scrolls'] = [];
  for (const child of root.children)
    if (child instanceof HTMLElement && !child.hasAttribute(LAYER)) {
      const still = stillOf(child, behind);
      frame.append(still.copy);
      scrolls.push(...still.scrolls);
    }

  // A card partly scrolled out of its list, or under a rail lying over the columns' scroller,
  // is copied as cut off as it was drawn: its copy flies over the headers and rails around it.
  const area = areaOf(root);
  const rails = sliding.filter((element) => element.matches('.board-rail'));
  const cards = new Map<string, { box: Box; cut: Cut; still: Still }>();
  for (const [key, place] of places) {
    const { box, shown, cut } = sight(place, root, area, rails);
    if (shown) cards.set(key, { box, cut, still: stillOf(place) });
  }

  const slides = sliding
    .filter((element) => shown(element, root))
    .map((element) => {
      const at = boxOf(element);
      const end = element.dataset.side === 'end';
      const dock = element.matches('[data-compact-dock]');
      return {
        box: at,
        still: stillOf(element, (original) => all.has(original)),
        dx: dock ? 0 : end ? box.x + box.width - at.x : box.x - (at.x + at.width),
        dy: dock ? box.y + box.height - at.y : 0,
        dock,
      };
    });
  return { root: box, chrome: { copy: frame, scrolls }, cards, slides };
}

/**
 * Draws `still` in `layer` over `box`, as `origin` places the layer. A copy that `fills` its
 * box takes its height too: the board's layouts stand absolutely in the half and size to it.
 */
function place(layer: HTMLElement, still: Still, box: Box, origin: Box, fills = false) {
  const holder = document.createElement('div');
  holder.style.position = 'absolute';
  holder.style.left = '0';
  holder.style.top = '0';
  holder.style.width = `${box.width}px`;
  holder.style.height = `${box.height}px`;
  holder.style.transform = `translate(${box.x - origin.x}px, ${box.y - origin.y}px)`;
  // Its own layer, laid out apart from the others as it moves and resizes.
  holder.style.contain = 'layout style';
  holder.style.willChange = 'transform';
  const { copy } = still;
  // The copy stands where its holder does, rather than where its own list placed it.
  copy.style.position = 'relative';
  copy.style.inset = 'auto';
  copy.style.transform = 'none';
  copy.style.translate = 'none';
  copy.style.width = '100%';
  if (fills) copy.style.height = '100%';
  copy.style.removeProperty('visibility');
  copy.style.removeProperty('opacity');
  copy.removeAttribute('hidden');
  holder.append(copy);
  layer.append(holder);
  for (const { element, top, left } of still.scrolls) {
    element.scrollTop = top;
    element.scrollLeft = left;
  }
  return holder;
}

type Spring = (typeof springs)[keyof typeof springs];
type Curve = (typeof curves)[keyof typeof curves];

/**
 * Runs `step` from 0 to 1 on a spring or curve, and `done` once, when it ends (`completed`) or
 * is cut short.
 * It steps by painted frames (`animateSteady`): the new layout's first frames are taken by
 * laying it out, and a clock would have the morph mostly over before it is drawn. A curve can
 * wait `delayMs` first, holding its first step.
 */
function run(
  motion: Spring | Curve,
  step: (t: number) => void,
  done: (completed: boolean) => void,
  delayMs = 0,
) {
  const progress = motionValue(0);
  progress.on('change', step);
  step(0);
  const running =
    'visualDuration' in motion
      ? animateSteadySpring(progress, 1, motion)
      : animateSteady(progress, 1, motion, delayMs);
  let ended = false;
  const end = (completed = false) => {
    if (ended) return;
    ended = true;
    stopSteady(progress);
    progress.destroy();
    done(completed);
  };
  void running.then(() => end(true));
  return end;
}

/**
 * Takes over an element's inline opacity and translate for the morph. Its own transitions
 * (a card slot fades as it dims) are held off meanwhile, or each step, and its hiding, would
 * ease in behind the morph: a card hidden under its copy would fade out beside it, and fade
 * back in after it landed.
 */
function seize(element: HTMLElement) {
  element.style.transition = 'none';
}

/**
 * Hands elements' styles back, without the change easing in through their transitions. Many
 * at once share the one style recalculation that keeps it from easing.
 */
function release(elements: HTMLElement | HTMLElement[], ...properties: string[]) {
  const all = Array.isArray(elements) ? elements : [elements];
  if (!all.length) return;
  for (const element of all)
    for (const property of properties) element.style.removeProperty(property);
  // The change is drawn before the elements' transitions return.
  void getComputedStyle(all[0]!).opacity;
  for (const element of all) element.style.removeProperty('transition');
}

function fadeIn(element: HTMLElement, curve: Curve) {
  seize(element);
  return run(
    curve,
    (t) => {
      element.style.opacity = String(t);
    },
    () => release(element, 'opacity'),
  );
}

/** Hidden by opacity rather than a clip, so it can still be picked up while its copy flies. */
function hide(element: HTMLElement) {
  seize(element);
  element.style.opacity = '0';
}

function reveal(elements: HTMLElement | HTMLElement[]) {
  release(elements, 'opacity');
}

function morph(root: HTMLElement, was: Before, compact: boolean) {
  const ends: (() => void)[] = [];
  const origin = boxOf(root);
  const layer = document.createElement('div');
  layer.setAttribute(LAYER, '');
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  // Clipped to the half as it narrows, so the task pane slides in over what is going. Above
  // the cards and columns (z-10) but under what floats over them once they rest: the rails
  // (z-20), the selection and search bars (z-30) and the compact dock (z-40). The cards come
  // to rest under the dock, so they travel under it as it rises, rather than hiding it until
  // they land.
  layer.className = 'pointer-events-none absolute inset-0 z-[15] overflow-hidden';
  root.append(layer);
  ends.push(() => layer.remove());
  // Once everything drawn in it has gone, so does the layer.
  const gone = (holder: HTMLElement) => {
    holder.remove();
    if (!layer.childElementCount) layer.remove();
  };

  // Behind the cards: the column surfaces and headers going, fading under their movement.
  const chrome = place(layer, was.chrome, was.root, origin, true);
  ends.push(
    run(
      curves.fade,
      (t) => {
        chrome.style.opacity = String(1 - t);
      },
      () => gone(chrome),
    ),
  );

  // The rails and dock going slide off the edge they stand at.
  const docks: HTMLElement[] = [];
  for (const slide of was.slides) {
    const holder = place(layer, slide.still, slide.box, origin, true);
    if (slide.dock) docks.push(holder);
    ends.push(
      run(
        springs.pane,
        (t) => {
          holder.style.translate = `${slide.dx * t}px ${slide.dy * t}px`;
        },
        () => gone(holder),
      ),
    );
  }

  // The new layout's own rails and dock come in from the edges the old ones left by.
  const area = boxOf(root);
  for (const element of root.querySelectorAll<HTMLElement>(SLIDING)) {
    if (element.closest(`[${LAYER}]`)) continue;
    const at = boxOf(element);
    const dock = element.matches('[data-compact-dock]');
    const dx = dock
      ? 0
      : element.dataset.side === 'end'
        ? area.x + area.width - at.x
        : area.x - (at.x + at.width);
    const dy = dock ? area.y + area.height - at.y : 0;
    seize(element);
    element.style.translate = `${dx}px ${dy}px`;
    ends.push(
      run(
        springs.pane,
        (t) => {
          element.style.translate = `${dx * (1 - t)}px ${dy * (1 - t)}px`;
        },
        () => release(element, 'translate'),
      ),
    );
  }

  // The new layout's labels settle in where the old ones stood, once those have faded with
  // what stands behind the cards.
  for (const element of root.querySelectorAll<HTMLElement>(LABEL)) {
    if (element.closest(`[${LAYER}], ${SLIDING}`)) continue;
    seize(element);
    ends.push(
      run(
        curves.enter,
        (t) => {
          element.style.opacity = String(t);
          element.style.translate = `0 ${(1 - t) * -12}px`;
        },
        () => release(element, 'opacity', 'translate'),
        curves.fade.duration * 1000,
      ),
    );
  }
  // The full layout's column surfaces fade in as the compact board's plain half fades out.
  if (!compact)
    for (const column of root.querySelectorAll<HTMLElement>('[data-column]'))
      ends.push(fadeIn(column, curves.fade));

  // Every card on screen is drawn where it was until it knows where it goes.
  const copies = new Map<string, HTMLElement>();
  // Each is cut off as it was, rather than drawn whole over the headers and rails around it,
  // and fades out where its list faded it.
  for (const [key, card] of was.cards) {
    const copy = place(layer, card.still, card.box, origin);
    maskReach(copy);
    cutCopy(copy, card.cut);
    copies.set(key, copy);
  }
  // The dock going stays over the cards, as it stood over them.
  const lift = () => {
    for (const dock of docks) if (dock.parentElement === layer) layer.append(dock);
  };
  lift();
  const hidden = [...cardsIn(root).values()];
  for (const element of hidden) hide(element);
  ends.push(() => {
    reveal(hidden);
  });

  // The new layout places its pages and galleries in its own effects: its cards are where
  // they go by the next frame, before it is drawn.
  const frame = requestAnimationFrame(() => {
    const now = cardsIn(root);
    const placed = new Set(now.values());
    reveal(hidden.filter((element) => !placed.has(element)));
    // Where every card stands is read before any is changed, which would have each read lay
    // the page out again.
    const cards = [...now].map(([key, element]) => ({ key, element, on: shown(element, root) }));
    const flights: {
      copy: HTMLElement;
      element: HTMLElement;
      from: Box;
      cut: Cut;
      clippers: HTMLElement[];
    }[] = [];
    const still: HTMLElement[] = [];
    const arriving: HTMLElement[] = [];
    for (const { key, element, on } of cards) {
      const copy = copies.get(key);
      if (copy && on) {
        copies.delete(key);
        hide(element);
        copy.style.height = 'auto';
        const { box: from, cut } = was.cards.get(key)!;
        flights.push({ copy, element, from, cut, clippers: clippersOf(element, root) });
        continue;
      }
      still.push(element);
      if (on) arriving.push(element);
    }
    reveal(still);
    for (const element of arriving) ends.push(fadeIn(element, curves.enter));
    // The cards travelling pass over the ones fading where they were.
    for (const { copy } of flights) layer.append(copy);
    lift();
    // One spring carries every card, so each frame reads where they all go before it moves
    // any: reading a place after moving a copy would lay the page out again for every card.
    // A place may still be settling (a page turning to it), so each copy heads for where its
    // card is now rather than where it was when it set off. Its clip and fade turn from what
    // cut the card off where it was to what cuts it off there, so it lands as cut off and
    // faded as the card.
    const fly = (t: number) => {
      const base = boxOf(layer);
      const area = areaOf(root);
      const targets = flights.map(({ element, clippers }) => {
        const box = boxOf(element);
        return { box, cut: cutOf(box, area, clippers.map(clipperOf), []) };
      });
      flights.forEach(({ copy, from, cut }, index) => {
        const to = targets[index]!;
        copy.style.transform = `translate(${from.x + (to.box.x - from.x) * t - base.x}px, ${from.y + (to.box.y - from.y) * t - base.y}px)`;
        copy.style.width = `${from.width + (to.box.width - from.width) * t}px`;
        cutCopy(copy, blendCut(cut, to.cut, t));
      });
    };
    // Landed, each card fades from its copy into itself: the card in place differs from what
    // was copied (the open task's ring, the fade at a list's scrolled edge), and a swap would
    // show it in one frame.
    const land = () => {
      reveal(flights.map(({ element }) => element));
      ends.push(
        run(
          curves.fade,
          (t) => {
            fly(1);
            for (const { copy } of flights) copy.style.opacity = String(1 - t);
          },
          () => {
            for (const { copy } of flights) gone(copy);
          },
        ),
      );
    };
    if (flights.length)
      ends.push(
        run(springs.smooth, fly, (completed) => {
          if (completed) return land();
          for (const { copy } of flights) gone(copy);
          reveal(flights.map(({ element }) => element));
        }),
      );
    // A card with no place on screen in the new layout fades where it was, cut off and faded at
    // its list's edge as it was.
    for (const copy of copies.values()) {
      copy.style.height = 'auto';
      const start = copy.style.transform;
      ends.push(
        run(
          curves.fold,
          (t) => {
            copy.style.transform = `${start} scale(${1 - 0.04 * t})`;
            copy.style.opacity = String(1 - t);
          },
          () => gone(copy),
        ),
      );
    }
  });
  ends.push(() => cancelAnimationFrame(frame));
  return ends;
}

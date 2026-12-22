import { type RefObject, useEffect, useSyncExternalStore } from 'react';
import { drawerTravel } from '@/components/Drawer/travel';

let covered = false;
const listeners = new Set<() => void>();

function setCovered(next: boolean) {
  if (covered === next) return;
  covered = next;
  for (const listener of listeners) listener();
}

/** Whether a drawer page rests over the whole board (`useCoverBoard`). */
export function isBoardCovered() {
  return covered;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** `isBoardCovered`, for a component that changes how it moves while the board is covered. */
export function useBoardCovered() {
  return useSyncExternalStore(subscribe, isBoardCovered, () => false);
}

/**
 * Marks the drawer holding `element` with `data-covers` while it rests over the whole width
 * of the screen, and tells the board it is covered (`isBoardCovered`), so its cards change
 * place at once rather than moving there.
 *
 * Narrowing the search narrows the board behind the drawer too, and the board repainted its
 * columns on every frame as their cards moved. On Android that work starved the WebView of
 * the GPU memory the drawer's own layers needed, so the results and the filter card blinked
 * out for a frame or several. The board stays painted, still, under the drawer's glass, as it
 * does under the backlog: hiding it flattened the glass at rest and brought it back on every
 * nudge. The mark waits for the drawer to come to rest and goes the moment it moves (the
 * person dragging it, or a slide).
 */
export function useCoverBoard(element: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const drawer = element.current?.closest<HTMLElement>('[data-drawer]');
    if (!drawer) return;
    let rest: string | null = null;
    let sliding = true;
    let frame = 0;
    const mark = (covers: boolean) => {
      drawer.toggleAttribute('data-covers', covers);
      setCovered(covers);
    };
    function check() {
      frame = 0;
      if (!drawer) return;
      if (drawerTravel(drawer) !== 0) {
        sliding = true;
        mark(false);
        frame = requestAnimationFrame(check);
        return;
      }
      // Where a slide ends is where the drawer rests; moving from there is a drag.
      if (sliding) rest = drawer.style.transform;
      sliding = false;
      mark(
        drawer.style.transform === rest &&
          drawer.getBoundingClientRect().width >= document.documentElement.clientWidth - 1,
      );
    }
    const queue = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    queue();
    const moves = new MutationObserver(queue);
    moves.observe(drawer, { attributes: true, attributeFilter: ['style'] });
    window.addEventListener('resize', queue);
    return () => {
      cancelAnimationFrame(frame);
      moves.disconnect();
      window.removeEventListener('resize', queue);
      mark(false);
    };
  }, [element]);
}

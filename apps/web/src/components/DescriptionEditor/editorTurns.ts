import { useEffect, useState } from 'react';
import { afterPaint } from '@/lib/motion';

/**
 * Read-only text (a thread's comments) takes its BlockNote editor one at a time (THR-284).
 * Each mount costs tens of milliseconds; a pane finishing its slide mounted a thread's worth
 * in one commit and stalled the page for hundreds. Waiting text shows its preview, which
 * draws it the same, and takes its turn a painted frame after the last one: text in view
 * first, then the rest nearest the view first, each of those when the page is idle so a
 * reader's scroll or click comes before it.
 */

type Waiting = { element: Element | null; inView: boolean; take: () => void };

const waiting = new Set<Waiting>();
const byElement = new Map<Element, Waiting>();
let cancel: (() => void) | null = null;

const observer =
  typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const turn = byElement.get(entry.target);
          if (turn) turn.inView = entry.isIntersecting;
        }
      });

/** How far an element lies outside the window, 0 if it is inside it or has no box. */
function distance(element: Element | null) {
  if (!element?.isConnected) return Number.POSITIVE_INFINITY;
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return Number.POSITIVE_INFINITY;
  if (rect.bottom < 0) return -rect.bottom;
  if (rect.top > window.innerHeight) return rect.top - window.innerHeight;
  return 0;
}

function next(): Waiting | null {
  let best: Waiting | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const turn of waiting) {
    if (turn.inView) return turn;
    const away = distance(turn.element);
    if (!best || away < bestDistance) {
      best = turn;
      bestDistance = away;
    }
  }
  return best;
}

const idle = (callback: () => void) => {
  if (typeof requestIdleCallback === 'undefined') {
    const timer = setTimeout(callback, 0);
    return () => clearTimeout(timer);
  }
  const request = requestIdleCallback(callback, { timeout: 500 });
  return () => cancelIdleCallback(request);
};

function schedule() {
  if (cancel || waiting.size === 0) return;
  // The frame that queued these has its own work to paint (the description's editor), and
  // the frame after a turn carries that turn's mount.
  const give = () => {
    cancel = null;
    // Asked again: text may have come into view, or gone, while the page was busy.
    const turn = next();
    if (!turn) return;
    release(turn);
    turn.take();
    schedule();
  };
  let stop = afterPaint(() => {
    if (next()?.inView) give();
    else stop = idle(give);
  });
  cancel = () => stop();
}

function release(turn: Waiting) {
  waiting.delete(turn);
  if (turn.element) {
    observer?.unobserve(turn.element);
    byElement.delete(turn.element);
  }
}

/**
 * Whether read-only text standing at `element` may mount its editor yet. It waits while
 * `wanted` (the pane has settled and its text is read-only) until its turn comes; once given,
 * the turn is kept. Text that is not `wanted` is never held back.
 */
export function useEditorTurn(element: Element | null, wanted: boolean) {
  const [given, setGiven] = useState(false);
  const waits = wanted && !given;
  useEffect(() => {
    if (!waits) return;
    const turn: Waiting = { element, inView: false, take: () => setGiven(true) };
    waiting.add(turn);
    if (element) {
      byElement.set(element, turn);
      observer?.observe(element);
    }
    schedule();
    return () => {
      release(turn);
      if (waiting.size === 0) {
        cancel?.();
        cancel = null;
      }
    };
  }, [waits, element]);
  return given;
}

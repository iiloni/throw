import { Check } from 'lucide-react';
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import { type PointerEvent, type ReactNode, useEffect, useRef } from 'react';
import { claims, MOVE_TOLERANCE, RELEASE_DISTANCE } from '@/components/Board/boardPull';
import { BACK_EDGE } from '@/components/Board/closedPull';
import { haptics } from '@/lib/haptics';
import { curves, springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

type Swipe = {
  pointerId: number;
  startX: number;
  startY: number;
  locked: boolean;
  armed: boolean;
};

/** How far past where letting go reads it the card goes before it stops following (px). */
const OVERDRAW = 48;

/**
 * An Unread card a touch swipes sideways to read (THR-292), after Catch's `SwipeArchiveCard`:
 * the card follows the finger and pulls a check out from behind it, which fills and pops with
 * a haptic once letting go would read it. Letting go there throws the card off the way it was
 * going and reads it (`onRead`), and its list folds the space away; short of it, the card
 * springs home.
 *
 * Only a touch swipes: a mouse has the card's Mark read. A touch claims the card only once it
 * sets off clearly sideways (`claims`), so a scroll or the switcher's pull keeps it, and never
 * from the screen's edges, where Android's back gesture begins.
 */
export function SwipeRead({
  enabled,
  onRead,
  children,
}: {
  enabled: boolean;
  /** Reads the card's task; it throws, as the write does, when it cannot. */
  onRead: (direction: 1 | -1) => void;
  children: ReactNode;
}) {
  const reducedMotion = useReducedMotion() ?? false;
  const x = useMotionValue(0);
  const cue = useMotionValue(0);
  const pop = useMotionValue(1);
  const side = useMotionValue(1);
  const root = useRef<HTMLDivElement>(null);
  const swipe = useRef<Swipe | null>(null);
  const suppressClick = useRef(false);
  const committing = useRef(false);
  // The check grows out from behind the card as it moves, whole by the point it would read.
  const reveal = useTransform(x, (offset) => Math.min(1, Math.abs(offset) / RELEASE_DISTANCE));
  const iconScale = useTransform(() => (0.6 + 0.4 * reveal.get()) * pop.get());
  const iconOpacity = useTransform(reveal, [0, 0.4, 1], [0, 0.6, 1]);
  const iconColor = useTransform(
    cue,
    (armed) =>
      `color-mix(in oklab, var(--brand-foreground) ${armed * 100}%, var(--muted-foreground))`,
  );
  // It rides the side the card uncovers, whichever way the finger goes.
  const justify = useTransform(side, (way) => (way > 0 ? 'flex-start' : 'flex-end'));
  // At rest the card's shadow and focus ring reach past it; moving, it is clipped to its place.
  const overflow = useTransform(x, (offset) => (offset === 0 ? 'visible' : 'hidden'));

  useEffect(() => {
    if (!enabled) swipe.current = null;
  }, [enabled]);

  function arm(armed: boolean) {
    root.current?.toggleAttribute('data-armed', armed);
    animate(cue, armed ? 1 : 0, reducedMotion ? { duration: 0 } : curves.fade);
    if (!reducedMotion) animate(pop, armed ? 1.2 : 1, armed ? springs.bouncy : springs.snappy);
  }

  function home() {
    animate(x, 0, reducedMotion ? { duration: 0 } : springs.snappy);
    arm(false);
  }

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'touch' || !enabled || committing.current) return;
    const target = event.target as Element;
    if (target.closest('[data-row-actions], [role="menu"]')) return;
    if (event.clientX < BACK_EDGE || event.clientX > window.innerWidth - BACK_EDGE) return;
    x.stop();
    suppressClick.current = false;
    swipe.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      locked: false,
      armed: false,
    };
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const state = swipe.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (!state.locked) {
      if (Math.hypot(dx, dy) < MOVE_TOLERANCE) return;
      // Anything but clearly sideways is a scroll or a pull, and the touch is theirs.
      if (!claims('left', dx, dy) && !claims('right', dx, dy)) {
        swipe.current = null;
        return;
      }
      state.locked = true;
      suppressClick.current = true;
      event.currentTarget.setPointerCapture?.(event.pointerId);
    }
    const limit = RELEASE_DISTANCE + OVERDRAW;
    const past = Math.abs(dx) - limit;
    // Past where it reads, the card still follows, more and more reluctantly.
    const offset = past > 0 ? Math.sign(dx) * (limit + past * 0.25) : dx;
    x.set(offset);
    if (dx !== 0) side.set(Math.sign(dx));
    const armed = Math.abs(dx) > RELEASE_DISTANCE;
    if (armed !== state.armed) {
      state.armed = armed;
      if (armed) haptics.threshold();
      arm(armed);
    }
  }

  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    const state = swipe.current;
    if (!state || state.pointerId !== event.pointerId) return;
    swipe.current = null;
    if (!state.locked) return;
    if (!state.armed) return home();
    const direction = x.get() < 0 ? -1 : 1;
    const width = event.currentTarget.clientWidth;
    committing.current = true;
    haptics.success();
    const read = () => {
      try {
        onRead(direction);
      } catch {
        committing.current = false;
        home();
      }
    };
    if (reducedMotion) return read();
    // Thrown off the way it was going, it reads once it is gone; the list then folds its place.
    animate(x, direction * (width + 32), curves.fold).then(read);
  }

  function onPointerCancel(event: PointerEvent<HTMLDivElement>) {
    if (swipe.current?.pointerId !== event.pointerId) return;
    const locked = swipe.current.locked;
    swipe.current = null;
    if (locked) home();
  }

  return (
    <motion.div
      ref={root}
      data-swipe-read={enabled ? '' : undefined}
      className={cn('relative rounded-2xl', enabled && 'touch-pan-y')}
      style={{ overflow }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onClickCapture={(event) => {
        if (!suppressClick.current && !committing.current) return;
        event.preventDefault();
        event.stopPropagation();
        suppressClick.current = false;
      }}
    >
      {enabled && (
        <motion.div
          aria-hidden
          data-swipe-read-backing=""
          className="absolute inset-0 flex items-center rounded-2xl bg-foreground/[0.06] px-5"
          style={{ justifyContent: justify }}
        >
          <motion.div
            data-swipe-read-cue=""
            className="absolute inset-0 rounded-2xl bg-brand"
            style={{ opacity: cue }}
          />
          <motion.div
            data-swipe-read-icon=""
            className="relative flex size-9 items-center justify-center"
            style={{ scale: iconScale, opacity: iconOpacity, color: iconColor }}
          >
            <Check className="size-6" strokeWidth={2.5} />
          </motion.div>
        </motion.div>
      )}
      <motion.div style={{ x }}>{children}</motion.div>
    </motion.div>
  );
}

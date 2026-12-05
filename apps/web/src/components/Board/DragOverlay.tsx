import { CornerDownRight } from 'lucide-react';
import { motion, useReducedMotion, useSpring, useTransform, useVelocity } from 'motion/react';
import { createPortal } from 'react-dom';
import { springs } from '@/lib/motion';
import { drag, overlayPosition, overlayWidth } from './drag';
import { type LandingCopy, landingCopies } from './landing';
import { identifier, type Task } from './model';
import { board, current } from './state';
import { TaskCard } from './TaskCard';

/**
 * The copy of the held card that follows the pointer. It lifts off the board, leans into its
 * own movement, and on release flies to wherever the card ended up. A held selection's other
 * cards then leave the stack behind it, each on a copy of its own (`landing.ts`).
 */
export function DragOverlay() {
  const held = drag.use();
  const state = board.use();
  const copies = landingCopies.use();
  const reduced = useReducedMotion();
  // The card swings back against the direction it is carried, like something held by a corner.
  const velocity = useVelocity(overlayPosition.x);
  const lean = useSpring(useTransform(velocity, [-1400, 0, 1400], [-6, 0, 6], { clamp: true }), {
    stiffness: 260,
    damping: 26,
  });
  if (!held) return null;
  const task = current(state).tasks.find((item) => item.id === held.ids[0]);
  if (!task) return null;
  const flying = held.phase === 'dragging';
  const more = held.ids.length - 1;
  // Over a dropzone the card is being sent, not placed: it shrinks to a token so the
  // zones around it stay readable.
  const token = flying && held.target?.kind === 'status';
  // Over a card's middle it is going into that card: it eases down, labelled with where.
  const parent =
    flying && held.nest ? current(state).tasks.find((item) => item.id === held.nest) : null;
  // Reduced motion keeps the copy flat and still: no lean, no lift, no shrinking flight.
  const scale = held.swallowed ? 0.2 : token ? 0.55 : parent ? 0.9 : flying && !reduced ? 1.05 : 1;
  // The stack stays until the copies that leave it are drawn, in the same frame.
  const stacked = copies.length === 0;
  const { tasks } = current(state);

  return createPortal(
    <>
      {/* Under the lead copy, deepest first, as the stack had them. */}
      {copies.toReversed().map((copy) => {
        const landing = tasks.find((item) => item.id === copy.id);
        return landing ? <Landing key={copy.id} copy={copy} task={landing} /> : null;
      })}
      <motion.div
        aria-hidden
        className="pointer-events-none fixed top-0 left-0 z-[60]"
        style={{ x: overlayPosition.x, y: overlayPosition.y, width: overlayWidth }}
      >
        <motion.div
          style={{
            rotate: flying && !token && !reduced ? lean : 0,
            // Scaled about the finger, so a shrinking card stays under it.
            transformOrigin: `${(held.grab.x / held.width) * 100}% ${held.grab.y}px`,
          }}
          initial={{ scale: 1 }}
          animate={{
            scale,
            opacity: held.swallowed ? 0 : token ? 0.92 : 1,
          }}
          transition={
            reduced
              ? { duration: 0 }
              : held.swallowed
                ? { duration: 0.28, ease: [0.2, 0, 0, 1] }
                : springs.snappy
          }
        >
          {/* A held selection travels as a stack with the count on top. */}
          {[2, 1]
            .filter((depth) => stacked && depth <= more)
            .map((depth) => (
              <div
                key={depth}
                className="absolute inset-0 rounded-2xl border border-border bg-card shadow-md"
                style={{ rotate: `${depth * 3}deg`, translate: `${depth * 4}px ${depth * 5}px` }}
              />
            ))}
          <div className="relative">
            <TaskCard task={task} overlay />
            {parent && (
              <motion.span
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduced ? { duration: 0 } : springs.snappy}
                className="-top-3 absolute left-3 flex max-w-[calc(100%-1.5rem)] items-center gap-1 rounded-full bg-foreground px-2.5 py-1 font-medium text-background text-xs shadow-md"
              >
                <CornerDownRight aria-hidden className="size-3 shrink-0" />
                <span className="truncate">
                  Subtask of {identifier(current(state).project, parent) ?? 'this task'}
                </span>
              </motion.span>
            )}
            {more > 0 && (
              <motion.span
                initial={false}
                // The count goes with the stack: its cards are each on their way.
                animate={{ opacity: stacked ? 1 : 0, scale: stacked ? 1 : 0.6 }}
                transition={reduced ? { duration: 0 } : springs.snappy}
                className="-top-2 -right-2 absolute flex h-6 min-w-6 items-center justify-center rounded-full bg-foreground px-1.5 font-semibold text-background text-xs tabular-nums"
              >
                {held.ids.length}
              </motion.span>
            )}
          </div>
        </motion.div>
      </motion.div>
    </>,
    document.body,
  );
}

/** A copy of a selected card flying from the stack to where its card landed. */
function Landing({ copy, task }: { copy: LandingCopy; task: Task }) {
  return (
    <motion.div
      aria-hidden
      data-landing-copy={copy.id}
      className="pointer-events-none fixed top-0 left-0 z-[60]"
      style={{
        x: copy.x,
        y: copy.y,
        width: copy.width,
        rotate: copy.rotate,
        scale: copy.scale,
        opacity: copy.opacity,
        transformOrigin: '50% 50%',
      }}
    >
      <TaskCard task={task} overlay />
    </motion.div>
  );
}

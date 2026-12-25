import { animate, motion, useIsPresent, useMotionValue, useReducedMotion } from 'motion/react';
import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

const instant = { duration: 0 };

/**
 * How far `element` stands from just past the `from` edge of the window. Never the other way: in
 * a task still sliding in it can be beyond that edge already, and then comes in with the task.
 */
function distanceTo(from: 'top' | 'left' | 'right', element: HTMLElement) {
  const rect = element.getBoundingClientRect();
  if (from === 'right') return Math.max(window.innerWidth - rect.left + 12, 0);
  return Math.min(-(from === 'left' ? rect.right : rect.bottom) - 12, 0);
}

/**
 * Catch's small glass toolbar that slides in from an edge of the screen and back out to it.
 * Render it inside `AnimatePresence`. From a side it floats over the task, above the dock.
 */
export function FloatingToolbar({
  label,
  from,
  className,
  surfaceClassName = 'rounded-[var(--dock-radius)]',
  children,
}: {
  label: string;
  from: 'top' | 'left' | 'right';
  className?: string;
  /** The glass's shape: the dock's rounded rectangle, or a header's pill. */
  surfaceClassName?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const isPresent = useIsPresent();
  const reducedMotion = useReducedMotion();
  const x = useMotionValue(0);
  const y = useMotionValue(0);
  const transition = reducedMotion ? instant : springs.smooth;
  const sideways = from !== 'top';

  useLayoutEffect(() => {
    if (!ref.current || reducedMotion) return;
    (sideways ? x : y).jump(distanceTo(from, ref.current));
  }, [from, sideways, reducedMotion, x, y]);

  useEffect(() => {
    // Presence can return before exit finishes; restart the slide in that case too.
    if (!isPresent) return;
    const slide = animate(sideways ? x : y, 0, transition);
    return () => slide.stop();
  }, [isPresent, sideways, x, y, transition]);

  return (
    <div
      ref={ref}
      inert={!isPresent}
      role="toolbar"
      aria-label={label}
      className={cn('shrink-0', className)}
    >
      <motion.div
        className={cn('glass flex p-1', surfaceClassName)}
        style={{ x, y }}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        variants={{
          // Measured as it leaves: its task may still have been opening when it came in.
          hidden: () => {
            const away = reducedMotion || !ref.current ? 0 : distanceTo(from, ref.current);
            return { opacity: 0, x: sideways ? away : 0, y: sideways ? 0 : away };
          },
        }}
        exit="hidden"
        transition={transition}
      >
        {children}
      </motion.div>
    </div>
  );
}

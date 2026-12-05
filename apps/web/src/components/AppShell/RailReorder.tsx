import { type HTMLMotionProps, Reorder, useDragControls, useReducedMotion } from 'motion/react';
import { type ReactNode, type Ref, type RefObject, useEffect, useRef, useState } from 'react';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

/** How far a pressed row moves before it is dragged, so a click with a shaky hand still clicks. */
export const RAIL_DRAG_THRESHOLD = 6;

/**
 * A row in the rail, or the rail's workspace menu, that a mouse or pen drags into a new place
 * among its `Reorder.Group`'s rows (THR-28). A press only becomes a drag once it has moved
 * `RAIL_DRAG_THRESHOLD` pixels, so clicks, right clicks and modified clicks act as before, and
 * the click that ends a drag is swallowed rather than opening the row. Touch is left to scroll
 * the rail; settings reorder the same lists by touch and keyboard.
 */
export function RailReorderItem<T>({
  value,
  enabled,
  within,
  onDrop,
  className,
  children,
  ref,
  ...props
}: Omit<
  HTMLMotionProps<'div'>,
  'value' | 'layout' | 'onDrop' | 'onDragStart' | 'onDragEnd' | 'children' | 'className' | 'ref'
> & {
  value: T;
  /** Off while there is nothing to reorder against. */
  enabled: boolean;
  /** The list the row stays within while dragged. */
  within: RefObject<HTMLElement | null>;
  /** Called when a drag lets go, wherever the row lands. */
  onDrop: () => void;
  className?: string;
  children: ReactNode;
  /** From an `asChild` trigger wrapping the row, such as a context menu's. */
  ref?: Ref<HTMLDivElement>;
}) {
  const controls = useDragControls();
  const reduced = useReducedMotion();
  const [dragging, setDragging] = useState(false);
  // Set from the drag's start until the click its release makes has gone by.
  const dragged = useRef(false);
  const release = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(release.current), []);
  return (
    <Reorder.Item
      {...props}
      ref={ref}
      as="div"
      value={value}
      dragListener={false}
      dragControls={controls}
      dragConstraints={within}
      dragElastic={0.08}
      // Only the rows' places animate: the rail's own width spring must not scale them.
      layout="position"
      transition={reduced ? { duration: 0 } : springs.smooth}
      data-rail-dragging={dragging ? '' : undefined}
      onPointerDown={(event) => {
        props.onPointerDown?.(event);
        if (
          !enabled ||
          event.button !== 0 ||
          event.pointerType === 'touch' ||
          event.ctrlKey ||
          event.metaKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        controls.start(event, { distanceThreshold: RAIL_DRAG_THRESHOLD });
      }}
      onDragStart={() => {
        clearTimeout(release.current);
        dragged.current = true;
        setDragging(true);
      }}
      onDragEnd={() => {
        setDragging(false);
        onDrop();
        // The click comes straight after the pointer is let go, before any timer.
        release.current = setTimeout(() => {
          dragged.current = false;
        });
      }}
      onClickCapture={(event) => {
        if (!dragged.current) return;
        event.preventDefault();
        event.stopPropagation();
      }}
      className={cn(
        'relative select-none',
        dragging && 'z-10 cursor-grabbing rounded-2xl bg-popover shadow-lg',
        className,
      )}
    >
      {children}
    </Reorder.Item>
  );
}

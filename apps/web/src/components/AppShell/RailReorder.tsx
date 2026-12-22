import { type HTMLMotionProps, Reorder, useDragControls, useReducedMotion } from 'motion/react';
import { type ReactNode, type Ref, type RefObject, useEffect, useRef, useState } from 'react';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

/** How long a row is pressed before it lifts to be dragged, so a hurried press never drags. */
export const RAIL_HOLD_MS = 260;
/** How far a press may wander while it is held, so a shaky hand still lifts the row or clicks. */
export const RAIL_DRAG_THRESHOLD = 6;

/**
 * A row in the rail, or the rail's workspace menu, that a mouse or pen drags into a new place
 * among its `Reorder.Group`'s rows (THR-28). A press lifts the row only once it has been held
 * still for `RAIL_HOLD_MS`; one that moves further than `RAIL_DRAG_THRESHOLD` first is not a
 * drag at all. So clicks, right clicks, modified clicks and quick flicks act as before, and the
 * click that ends a drag is swallowed rather than opening the row. A lifted row let go where it
 * was still clicks. Touch is left to scroll the rail; settings reorder the same lists by touch
 * and keyboard.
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
  const [lifted, setLifted] = useState(false);
  // Set from the drag's start until the click its release makes has gone by.
  const dragged = useRef(false);
  const release = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Stops the press being watched: before it lifts, or until a lifted row is let go.
  const press = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      clearTimeout(release.current);
      press.current?.();
    },
    [],
  );
  const hold = (down: PointerEvent) => {
    press.current?.();
    let latest = down;
    const timer = setTimeout(() => {
      stop();
      setLifted(true);
      // From where the pointer is now, so the row does not jump back to where it was pressed.
      controls.start(latest);
      const letGo = (event: PointerEvent) => {
        if (event.pointerId === down.pointerId) settle();
      };
      const settle = () => {
        window.removeEventListener('pointerup', letGo, true);
        window.removeEventListener('pointercancel', letGo, true);
        press.current = null;
        setLifted(false);
      };
      window.addEventListener('pointerup', letGo, true);
      window.addEventListener('pointercancel', letGo, true);
      press.current = settle;
    }, RAIL_HOLD_MS);
    const move = (event: PointerEvent) => {
      if (event.pointerId !== down.pointerId) return;
      latest = event;
      const moved = Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY);
      if (moved > RAIL_DRAG_THRESHOLD) stop();
    };
    const end = (event: PointerEvent) => {
      if (event.pointerId === down.pointerId) stop();
    };
    const stop = () => {
      clearTimeout(timer);
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', end, true);
      window.removeEventListener('pointercancel', end, true);
      press.current = null;
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
    press.current = stop;
  };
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
      data-rail-lifted={lifted || dragging ? '' : undefined}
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
        hold(event.nativeEvent);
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
        (lifted || dragging) && 'z-10 cursor-grabbing rounded-2xl bg-popover shadow-lg',
        className,
      )}
    >
      {children}
    </Reorder.Item>
  );
}

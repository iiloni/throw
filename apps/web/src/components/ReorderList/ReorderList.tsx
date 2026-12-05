import { GripVertical } from 'lucide-react';
import { type DragControls, Reorder, useDragControls, useReducedMotion } from 'motion/react';
import { type KeyboardEvent, type ReactNode, type RefObject, useRef, useState } from 'react';
import { Hint } from '@/components/Hint/Hint';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { useHeldOrder } from '@/lib/reorder';
import { cn } from '@/lib/utils';

type Row = { id: string; name: string };

/**
 * Rows on a settings card put in order by their handle: dragged, by touch too, or moved with
 * the arrow keys while it has focus. As status settings order statuses, without their menu.
 */
export function ReorderList<T extends Row>({
  label,
  items,
  move,
  children,
}: {
  /** Names the list, and what each handle reorders. */
  label: string;
  items: readonly T[];
  move: (id: string, before: T | null, after: T | null) => void;
  /** What a row shows, before its handle. */
  children: (item: T) => ReactNode;
}) {
  const order = useHeldOrder(items, move);
  const list = useRef<HTMLUListElement>(null);
  const [said, say] = useState('');
  const step = (item: T, by: 1 | -1) => {
    if (!order.step(item.id, by)) return;
    haptics.selection();
    const at = order.rows.findIndex((row) => row.id === item.id) + by + 1;
    say(`${item.name}, ${at} of ${order.rows.length}`);
  };
  return (
    <>
      <Reorder.Group
        ref={list}
        as="ul"
        axis="y"
        aria-label={label}
        values={order.rows}
        onReorder={(next: T[]) => {
          if (next.some((row, index) => row.id !== order.rows[index]?.id)) haptics.selection();
          order.reorder(next);
        }}
        className="flex flex-col divide-y divide-foreground/[0.06]"
      >
        {order.rows.map((item) => (
          <ReorderRow
            key={item.id}
            item={item}
            list={list}
            onStep={(by) => step(item, by)}
            onDrop={() => order.drop(item.id)}
          >
            {children(item)}
          </ReorderRow>
        ))}
      </Reorder.Group>
      {/* Where a keyboard move left the row, for a screen reader that cannot see it go. */}
      <p aria-live="polite" className="sr-only">
        {said}
      </p>
    </>
  );
}

function ReorderRow<T extends Row>({
  item,
  list,
  onStep,
  onDrop,
  children,
}: {
  item: T;
  list: RefObject<HTMLUListElement | null>;
  onStep: (by: 1 | -1) => void;
  onDrop: () => void;
  children: ReactNode;
}) {
  const controls = useDragControls();
  const reduced = useReducedMotion();
  const [dragging, setDragging] = useState(false);
  return (
    <Reorder.Item
      as="li"
      value={item}
      aria-label={item.name}
      dragListener={false}
      dragControls={controls}
      dragConstraints={list}
      dragElastic={0.1}
      transition={reduced ? { duration: 0 } : springs.smooth}
      onDragStart={() => setDragging(true)}
      onDragEnd={() => {
        setDragging(false);
        onDrop();
      }}
      className={cn(
        'relative flex min-h-14 items-center gap-3 py-1.5 pr-1 pl-4 first:rounded-t-2xl last:rounded-b-2xl',
        dragging && 'z-10 rounded-2xl bg-popover shadow-lg',
      )}
    >
      {children}
      <MoveHandle name={item.name} controls={controls} onStep={onStep} />
    </Reorder.Item>
  );
}

/**
 * Only the handle starts a drag, so the rest of the row scrolls the page on a touch screen.
 * Focused, the arrow keys move the row instead.
 */
function MoveHandle({
  name,
  controls,
  onStep,
}: {
  name: string;
  controls: DragControls;
  onStep: (by: 1 | -1) => void;
}) {
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const by = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!by) return;
    event.preventDefault();
    onStep(by);
  };
  return (
    <Hint label="Drag, or use the arrow keys, to reorder" describe>
      <button
        type="button"
        aria-label={`Reorder ${name}`}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          haptics.longPress();
          controls.start(event);
        }}
        onKeyDown={onKeyDown}
        className="ml-auto flex size-11 shrink-0 cursor-grab touch-none items-center justify-center rounded-xl text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVertical className="size-4" aria-hidden />
      </button>
    </Hint>
  );
}

import { animate, motion, useMotionValue, useReducedMotion } from 'motion/react';
import { useLayoutEffect, useRef } from 'react';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

export type SegmentedOption<T> = { value: T; label: string };

/**
 * A row of a few choices with a sliding mark under the chosen one, as the theme picker has it
 * and Catch's clock and snooze settings do. The mark is one element springing to the chosen
 * button's measured place, so it slides wherever the row sits: a shared layout animation
 * snapped inside a dialog that scrolls and re-centres as the content below the row changes.
 */
export function SegmentedChoice<T extends string | number>({
  legend,
  options,
  value,
  onChange,
}: {
  legend: string;
  options: readonly SegmentedOption<T>[];
  value: T;
  onChange: (value: T) => void;
}) {
  const row = useRef<HTMLFieldSetElement>(null);
  const x = useMotionValue(0);
  const width = useMotionValue(0);
  const placed = useRef(false);
  const reducedMotion = useReducedMotion();
  const index = options.findIndex((option) => option.value === value);
  const chosen = useRef(index);
  chosen.current = index;

  // Places the mark on the chosen button: sprung when the choice changes, at once otherwise.
  const place = useRef((_at: number, _spring: boolean) => {});
  place.current = (at: number, spring: boolean) => {
    const button = row.current?.querySelectorAll<HTMLElement>('[data-segment]')[at];
    if (!button) return;
    if (spring && placed.current && !reducedMotion) {
      animate(x, button.offsetLeft, springs.snappy);
      animate(width, button.offsetWidth, springs.snappy);
    } else {
      x.jump(button.offsetLeft);
      width.jump(button.offsetWidth);
    }
    placed.current = true;
  };

  useLayoutEffect(() => {
    place.current(index, true);
  }, [index]);

  // A row resized (a window drag, a font load) moves the mark with it, not after it. One
  // observer for the row's life: a new one reports at once, which would cut a slide short.
  useLayoutEffect(() => {
    const fieldset = row.current;
    if (!fieldset || typeof ResizeObserver === 'undefined') return;
    let first = true;
    const observer = new ResizeObserver(() => {
      if (first) first = false;
      else place.current(chosen.current, false);
    });
    observer.observe(fieldset);
    return () => observer.disconnect();
  }, []);

  return (
    <fieldset ref={row} className="relative grid min-w-0 auto-cols-fr grid-flow-col gap-1 p-1.5">
      <legend className="sr-only">{legend}</legend>
      {index >= 0 && (
        <motion.span
          aria-hidden
          className="absolute top-1.5 bottom-1.5 left-0 rounded-xl bg-card shadow-sm"
          style={{ x, width }}
        />
      )}
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            data-segment=""
            aria-pressed={selected}
            onClick={() => {
              if (selected) return;
              haptics.selection();
              onChange(option.value);
            }}
            className={cn(
              'relative rounded-xl py-2.5 font-medium text-sm outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
              selected ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
          </button>
        );
      })}
    </fieldset>
  );
}

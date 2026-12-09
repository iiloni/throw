import { motion } from 'motion/react';
import { useId } from 'react';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

export type SegmentedOption<T> = { value: T; label: string };

/**
 * A row of a few choices with a sliding mark under the chosen one, as the theme picker has it
 * and Catch's clock and snooze settings do.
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
  // Each control's mark slides within it alone.
  const layoutId = useId();
  return (
    <fieldset className="grid min-w-0 auto-cols-fr grid-flow-col gap-1 p-1.5">
      <legend className="sr-only">{legend}</legend>
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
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
            {selected && (
              <motion.span
                layoutId={layoutId}
                aria-hidden
                className="absolute inset-0 rounded-xl bg-card shadow-sm"
                transition={springs.snappy}
              />
            )}
            <span className="relative">{option.label}</span>
          </button>
        );
      })}
    </fieldset>
  );
}

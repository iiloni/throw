import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react';
import { type PointerEvent, useEffect, useState } from 'react';
import { useHour12 } from '@/lib/clock';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';

type Props = {
  /** The chosen time of day, as `HH:MM`. */
  value: string;
  onChange: (value: string) => void;
  /** Whether hours run 1 to 12 with AM and PM. Follows the clock setting unless given. */
  hour12?: boolean;
  className?: string;
};

const pad = (value: number) => String(value).padStart(2, '0');

/** How far from the dial's center its numbers sit, as a share of its width. */
const OUTER = 39;
const INNER = 23;

/** Where a twelfth (or sixtieth) of the way round the dial is, in percent of its box. */
function place(turn: number, radius: number) {
  const angle = turn * 2 * Math.PI;
  return { x: 50 + radius * Math.sin(angle), y: 50 - radius * Math.cos(angle) };
}

/**
 * A clock face: the hour is tapped or dragged to, then the minute. Dragging the hand
 * reaches every minute; the numbers on the face are the fives.
 */
export function TimePicker({ value, onChange, hour12: given, className }: Props) {
  const setting = useHour12();
  const hour12 = given ?? setting;
  const [hour = 0, minute = 0] = value.split(':').map(Number);
  const [mode, setMode] = useState<'hour' | 'minute'>('hour');
  const [dragging, setDragging] = useState(false);
  const reducedMotion = useReducedMotion();
  const afternoon = hour >= 12;
  const set = (nextHour: number, nextMinute: number) => {
    if (nextHour === hour && nextMinute === minute) return;
    haptics.selection();
    onChange(`${pad(nextHour)}:${pad(nextMinute)}`);
  };

  // Twelve hours go round once; on a 24 hour clock the afternoon is an inner ring.
  const hours = Array.from({ length: hour12 ? 12 : 24 }, (_, index) => {
    const inner = index >= 12;
    const position = index % 12;
    const value24 = hour12
      ? position + (afternoon ? 12 : 0)
      : inner
        ? (position + 12) % 24 === 12
          ? 0
          : position + 12
        : position === 0
          ? 12
          : position;
    return {
      hour: value24,
      shown: hour12 ? String(position === 0 ? 12 : position) : pad(value24),
      ...place(position / 12, inner ? INNER : OUTER),
    };
  });
  const minutes = Array.from({ length: 12 }, (_, index) => ({
    minute: index * 5,
    shown: pad(index * 5),
    ...place(index / 12, OUTER),
  }));
  const handTurn = mode === 'hour' ? (hour % 12) / 12 : minute / 60;
  const handRadius = mode === 'hour' && !hour12 && (hour === 0 || hour > 12) ? INNER : OUTER;
  const rotation = useMotionValue(handTurn * 360);
  const radius = useMotionValue(handRadius);
  const handX = useTransform(() => place(rotation.get() / 360, radius.get()).x);
  const handY = useTransform(() => place(rotation.get() / 360, radius.get()).y);

  useEffect(() => {
    // Take the shortest arc, including across twelve, rather than cutting through the dial.
    const from = rotation.get();
    const to = from + ((((handTurn * 360 - from) % 360) + 540) % 360) - 180;
    if (reducedMotion || dragging) {
      rotation.jump(to);
      radius.jump(handRadius);
      return;
    }
    const turn = animate(rotation, to, springs.snappy);
    const reach = animate(radius, handRadius, springs.snappy);
    return () => {
      turn.stop();
      reach.stop();
    };
  }, [handTurn, handRadius, dragging, reducedMotion, rotation, radius]);

  function point(event: PointerEvent<HTMLDivElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (bounds.width === 0) return;
    const x = event.clientX - (bounds.left + bounds.width / 2);
    const y = event.clientY - (bounds.top + bounds.height / 2);
    const turn = (Math.atan2(x, -y) / (2 * Math.PI) + 1) % 1;
    if (mode === 'minute') {
      set(hour, Math.round(turn * 60) % 60);
      return;
    }
    const position = Math.round(turn * 12) % 12;
    const inner = !hour12 && Math.hypot(x, y) < (bounds.width * (OUTER + INNER)) / 200;
    const match = hours[position + (inner ? 12 : 0)];
    if (match) set(match.hour, minute);
  }

  const readout = (shown: string, of: 'hour' | 'minute', label: string) => (
    <button
      type="button"
      aria-pressed={mode === of}
      onClick={() => {
        haptics.toggle();
        setMode(of);
      }}
      className={cn(
        'flex h-12 w-14 min-w-10 shrink items-center justify-center rounded-xl px-2 font-medium text-3xl tabular-nums outline-none transition-colors duration-200 focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset',
        mode === of ? 'glass-chosen' : 'bg-foreground/[0.06]',
      )}
    >
      {/* Named with its value, so it is not only "Hour" to someone who cannot see it. */}
      <span className="sr-only">{label} </span>
      {shown}
    </button>
  );

  return (
    <div className={cn('flex flex-col items-center gap-3', className)}>
      <div className="flex max-w-full items-center gap-1.5">
        {readout(hour12 ? String(hour % 12 === 0 ? 12 : hour % 12) : pad(hour), 'hour', 'Hour')}
        <span aria-hidden className="font-medium text-2xl text-muted-foreground">
          :
        </span>
        {readout(pad(minute), 'minute', 'Minute')}
        {hour12 && (
          <div className="ml-1.5 flex h-12 shrink-0 gap-1 rounded-xl bg-foreground/[0.06] p-1">
            {(['AM', 'PM'] as const).map((period) => {
              const selected = (period === 'PM') === afternoon;
              return (
                <button
                  key={period}
                  type="button"
                  data-period={period}
                  aria-pressed={selected}
                  onClick={() => {
                    if (!selected) set((hour + 12) % 24, minute);
                  }}
                  className={cn(
                    'h-full min-w-11 rounded-lg px-2 font-medium text-sm outline-none transition-colors duration-200 focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset',
                    selected ? 'glass-chosen' : 'text-foreground/80',
                  )}
                >
                  {period}
                </button>
              );
            })}
          </div>
        )}
      </div>
      {/* A fieldset lays its children out in a box of its own, so the face is a div inside it. */}
      <fieldset
        aria-label={mode === 'hour' ? 'Hours' : 'Minutes'}
        className="w-full min-w-0 max-w-60"
      >
        <div
          // The face takes the drag itself, rather than scrolling the panel under it.
          className="relative aspect-square w-full touch-none select-none rounded-full bg-foreground/[0.06]"
          onClickCapture={(event) => {
            // Pointer handlers already chose the value. A touch's later click can hit
            // a minute button that replaced the hour; keep clicks for keyboard/AT only.
            if (event.detail > 0) event.stopPropagation();
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            setDragging(true);
            event.currentTarget.setPointerCapture?.(event.pointerId);
            point(event);
          }}
          onPointerMove={(event) => {
            if (dragging) point(event);
          }}
          onPointerUp={() => {
            if (!dragging) return;
            setDragging(false);
            // With the hour chosen, the minute is next.
            if (mode === 'hour') setMode('minute');
          }}
          onPointerCancel={() => {
            setDragging(false);
          }}
        >
          <svg aria-hidden viewBox="0 0 100 100" className="absolute inset-0 size-full">
            <motion.line
              x1="50"
              y1="50"
              x2={handX}
              y2={handY}
              strokeWidth="0.8"
              className="stroke-[var(--chosen-accent,var(--primary))]"
            />
            <circle
              cx="50"
              cy="50"
              r="1.5"
              className="fill-[var(--chosen-accent,var(--primary))]"
            />
            <motion.circle
              cx={handX}
              cy={handY}
              r="7.5"
              className="fill-[var(--chosen-accent,var(--primary))]"
            />
          </svg>
          {mode === 'hour'
            ? hours.map((option) => (
                <button
                  key={option.hour}
                  type="button"
                  data-hour={option.hour}
                  aria-pressed={option.hour === hour}
                  onClick={() => {
                    set(option.hour, minute);
                    setMode('minute');
                  }}
                  style={{ left: `${option.x}%`, top: `${option.y}%` }}
                  className={cn(
                    'absolute flex size-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full tabular-nums outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset',
                    option.hour === hour
                      ? 'font-medium text-[var(--chosen-on-accent,var(--primary-foreground))]'
                      : 'text-foreground/80',
                    !hour12 && option.hour !== 12 && (option.hour === 0 || option.hour > 12)
                      ? 'text-xs'
                      : 'text-sm',
                  )}
                >
                  {option.shown}
                </button>
              ))
            : minutes.map((option) => (
                <button
                  key={option.minute}
                  type="button"
                  data-minute={option.minute}
                  aria-pressed={option.minute === minute}
                  onClick={() => set(hour, option.minute)}
                  style={{ left: `${option.x}%`, top: `${option.y}%` }}
                  className={cn(
                    'absolute flex size-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-sm tabular-nums outline-none focus-visible:ring-[3px] focus-visible:ring-ring/60 focus-visible:ring-inset',
                    option.minute === minute
                      ? 'font-medium text-[var(--chosen-on-accent,var(--primary-foreground))]'
                      : 'text-foreground/80',
                  )}
                >
                  {option.shown}
                </button>
              ))}
        </div>
      </fieldset>
    </div>
  );
}

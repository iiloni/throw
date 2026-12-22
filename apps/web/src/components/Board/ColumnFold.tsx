import { ChevronsRightLeft } from 'lucide-react';
import { AnimatePresence, motion, useIsPresent, useReducedMotion } from 'motion/react';
import { useEffect, useRef, useState } from 'react';
import { IconButton } from '@/components/IconButton/IconButton';
import { haptics } from '@/lib/haptics';
import { springs } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { LONG_PRESS_MS, TOUCH_SLOP } from './drag';
import type { Status } from './model';
import { isColumnEmpty } from './state';
import type { Folding } from './useColumnPager';

type Choice = 'open' | 'auto' | 'fold';

const CHOICES: [Choice, string][] = [
  ['open', 'Open'],
  ['auto', 'Auto'],
  ['fold', 'Fold'],
];

/** The button's width at rest, which the choices grow out of and shrink back into. */
const BUTTON = 36;
/** Each choice's width, so the open row's width is known before it is drawn. */
const SEGMENT = 56;
const GAP = 4;
const OPEN_WIDTH = CHOICES.length * SEGMENT + (CHOICES.length - 1) * GAP + 2 * GAP;

/**
 * The current phone column's fold control at the end of its name's row (THR-291). Where the
 * board offers auto-collapse, a tap grows it in place into three ways for the column to be:
 * Open, Auto (folds while the column holds no cards) and Fold. Held, it folds at once, as a tap
 * did before. Open and Fold both turn auto off, so a column folded here stays folded until it
 * is opened by hand. Auto chosen again on an empty column, opened by hand, folds it and keeps
 * auto on.
 */
export function ColumnFold({
  status,
  folding,
  onFolded,
}: {
  status: Status;
  folding: Folding;
  /** Before the column folds from here, so focus can follow it to its handle. */
  onFolded: () => void;
}) {
  const reduced = useReducedMotion() ?? false;
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const held = useRef(false);
  const auto = folding.auto;
  const on = auto?.on(status.id) ?? false;
  const chosen: Choice = on ? 'auto' : 'open';

  // Folded from here, it stays folded until opened by hand: auto goes off with it.
  const fold = () => {
    onFolded();
    if (on) auto?.set(status.id, false);
    folding.onCollapse(status.id);
  };

  // Another column on screen closes the choices.
  const [column, setColumn] = useState(status.id);
  if (column !== status.id) {
    setColumn(status.id);
    setOpen(false);
  }

  // A tap anywhere else, or Escape, closes them; Escape gives focus back to the button.
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && root.current?.contains(event.target)) return;
      setOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', onEscape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', onEscape, true);
    };
  }, [open]);

  useEffect(() => () => window.clearTimeout(hold.current?.timer), []);
  const release = () => {
    window.clearTimeout(hold.current?.timer);
    hold.current = null;
  };

  const choose = (choice: Choice) => {
    setOpen(false);
    // Auto chosen again on an empty column opened by hand folds it as emptying would, on auto.
    if (choice === 'auto' && on && isColumnEmpty(status.id)) {
      haptics.selection();
      onFolded();
      folding.onCollapse(status.id);
      return;
    }
    if (choice === chosen) {
      button.current?.focus();
      return;
    }
    haptics.selection();
    if (choice === 'fold') return fold();
    auto?.set(status.id, choice === 'auto');
    button.current?.focus();
  };

  return (
    <span
      ref={root}
      data-column-color={status.color ?? undefined}
      className="relative flex shrink-0"
    >
      <IconButton
        ref={button}
        label={auto ? `Folding for ${status.name}` : `Collapse ${status.name} column`}
        aria-expanded={auto ? open : true}
        tooltip={false}
        className="relative size-9 touch-manipulation select-none text-muted-foreground [-webkit-touch-callout:none] active:bg-foreground/[0.06]"
        // A held touch would also bring up the browser's menu.
        onContextMenu={(event) => event.preventDefault()}
        onPointerDown={(event) => {
          held.current = false;
          release();
          if (!auto || event.button !== 0) return;
          const { clientX: x, clientY: y } = event;
          hold.current = {
            x,
            y,
            timer: window.setTimeout(() => {
              hold.current = null;
              held.current = true;
              haptics.longPress();
              fold();
            }, LONG_PRESS_MS),
          };
        }}
        onPointerMove={(event) => {
          const at = hold.current;
          if (at && Math.hypot(event.clientX - at.x, event.clientY - at.y) > TOUCH_SLOP) release();
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        onClick={() => {
          // The release that ends a hold is not a tap.
          if (held.current) {
            held.current = false;
            return;
          }
          if (!auto) return fold();
          haptics.toggle();
          setOpen(true);
        }}
      >
        <ChevronsRightLeft />
        {on && (
          <span
            aria-hidden
            data-auto-fold=""
            className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[color:var(--column-accent,var(--foreground))]"
          />
        )}
      </IconButton>
      <AnimatePresence>
        {open && (
          <FoldChoices
            key="choices"
            name={status.name}
            chosen={chosen}
            reduced={reduced}
            onChoose={choose}
          />
        )}
      </AnimatePresence>
    </span>
  );
}

/** The three choices, grown from the button. Leaving, they shrink back and take no touches. */
function FoldChoices({
  name,
  chosen,
  reduced,
  onChoose,
}: {
  name: string;
  chosen: Choice;
  reduced: boolean;
  onChoose: (choice: Choice) => void;
}) {
  const present = useIsPresent();
  return (
    <motion.div
      role="radiogroup"
      aria-label={`Folding for ${name}`}
      inert={!present}
      className="absolute top-0 right-0 z-10 flex h-9 justify-end overflow-hidden rounded-xl bg-background"
      initial={reduced ? { opacity: 0 } : { width: BUTTON, opacity: 0 }}
      animate={{ width: OPEN_WIDTH, opacity: 1 }}
      exit={reduced ? { opacity: 0 } : { width: BUTTON, opacity: 0 }}
      transition={
        reduced
          ? { duration: 0.15 }
          : { ...springs.snappy, opacity: { duration: 0.12, ease: 'easeOut' } }
      }
      onKeyDown={(event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const radios = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')];
        const at = radios.indexOf(document.activeElement as HTMLElement);
        const step = event.key === 'ArrowRight' ? 1 : -1;
        radios[(at + step + radios.length) % radios.length]?.focus();
      }}
    >
      <span
        className="flex h-full shrink-0 items-center rounded-xl bg-foreground/[0.06]"
        style={{ width: OPEN_WIDTH, gap: GAP, padding: GAP }}
      >
        {CHOICES.map(([choice, label], index) => (
          <motion.button
            key={choice}
            type="button"
            role="radio"
            aria-checked={choice === chosen}
            // Focus lands on the choice in effect, as in any radio group.
            autoFocus={choice === chosen}
            tabIndex={choice === chosen ? 0 : -1}
            onClick={() => onChoose(choice)}
            initial={reduced ? false : { opacity: 0, x: 8 }}
            animate={{ opacity: 1, x: 0 }}
            transition={
              reduced
                ? { duration: 0 }
                : { ...springs.snappy, delay: 0.03 * (CHOICES.length - index) }
            }
            className={cn(
              'h-7 shrink-0 rounded-lg font-medium text-xs outline-none transition-colors focus-visible:ring-[3px] focus-visible:ring-ring/60',
              choice === chosen
                ? 'segment-chosen text-foreground'
                : 'text-muted-foreground active:bg-foreground/[0.06]',
            )}
            style={{ width: SEGMENT }}
          >
            {label}
          </motion.button>
        ))}
      </span>
    </motion.div>
  );
}

import { Capacitor } from '@capacitor/core';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react';
import { Slot } from 'radix-ui';
import {
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  QuietModeHeading,
  QuietModeQueueBody,
  type QuietModeQueueView,
  type QuietModeState,
} from '@/components/AppShell/QuietModeQueue';
import { cn } from '@/lib/utils';
import { quietModeHint, useQuietModeQueue } from '@/lib/webhookQuietMode';

/** As long as a hint waits (TooltipProvider), so passing down the rail does not flash it. */
const OPEN_DELAY = 300;
const CLOSE_DELAY = 120;

const finePointer = () =>
  typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

type Mode = QuietModeState;

/**
 * The rail's Quiet mode toggle, with a preview of what it holds (THR-253) in place of its hint
 * while it is on: a mouse resting on it, or the keyboard reaching it, shows the deliveries that
 * will send when it is turned off, read again from the server each time it opens. While off,
 * the toggle keeps its ordinary hint, since nothing is held. Like a hint it never takes the
 * pointer, a press or Escape closes it, and touch never shows it.
 *
 * `children` is the one control; the handlers and description pass to it through a slot, so
 * the control stays mounted (and focused) as quiet mode turns on and off.
 */
export function QuietModeHoverCard({
  workspaceId,
  mode,
  children,
}: {
  workspaceId: string | undefined;
  mode: Mode;
  children: ReactElement;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [open, setOpen] = useState(false);
  const timer = useRef(0);
  const enabled = mode.quiet && Capacitor.getPlatform() !== 'android';
  const shown = open && enabled;
  const queue = useQuietModeQueue(workspaceId, shown);
  const hintId = useId();
  const cardId = useId();

  const show = (next: boolean, delay = 0) => {
    window.clearTimeout(timer.current);
    if (delay) timer.current = window.setTimeout(() => setOpen(next), delay);
    else setOpen(next);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!shown) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // The card takes this Escape, so a board behind it does not also close or deselect.
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener('keydown', dismiss, true);
    return () => window.removeEventListener('keydown', dismiss, true);
  }, [shown]);

  const handlers = enabled
    ? {
        onPointerEnter: (event: PointerEvent<HTMLElement>) => {
          if (event.pointerType === 'mouse' && event.buttons === 0 && finePointer())
            show(true, OPEN_DELAY);
        },
        onPointerLeave: () => show(false, CLOSE_DELAY),
        // A press toggles quiet mode; the card it was about goes with it.
        onPointerDown: () => show(false),
        // Focus a menu or dialog handed back is not a request for the card; the keyboard's is.
        onFocus: (event: FocusEvent<HTMLElement>) => {
          if (event.currentTarget.matches(':focus-visible')) show(true);
        },
        onBlur: () => show(false),
      }
    : {};

  return (
    <>
      <Slot.Root
        ref={setAnchor}
        {...handlers}
        aria-describedby={enabled ? (shown ? `${hintId} ${cardId}` : hintId) : undefined}
      >
        {children}
      </Slot.Root>
      {enabled &&
        createPortal(
          <span id={hintId} hidden>
            {quietModeHint(mode.quiet, mode.usable)}
          </span>,
          document.body,
        )}
      {shown && anchor && <QuietModeCard id={cardId} anchor={anchor} mode={mode} queue={queue} />}
    </>
  );
}

/** The preview itself, beside the rail and outside it, so the rail's clipping never cuts it. */
export function QuietModeCard({
  id,
  anchor,
  mode,
  queue,
}: {
  id?: string;
  anchor: Element;
  mode: Mode;
  queue: QuietModeQueueView;
}) {
  const { refs, floatingStyles, placement } = useFloating({
    elements: { reference: anchor },
    placement: 'right-end',
    middleware: [
      offset(10),
      flip({ padding: 8 }),
      shift({ padding: 8 }),
      // Never taller than the window: it takes no pointer, so what it cuts off is only counted.
      size({
        padding: 8,
        apply({ availableHeight, elements }) {
          elements.floating.style.maxHeight = `${Math.max(0, availableHeight)}px`;
        },
      }),
    ],
    whileElementsMounted: autoUpdate,
  });
  const side = placement.split('-')[0];
  return createPortal(
    <div
      ref={refs.setFloating}
      style={floatingStyles}
      className="pointer-events-none z-[75]"
      data-quiet-mode-card=""
    >
      <div
        id={id}
        role="tooltip"
        data-side={side}
        className={cn(
          'glass-thick flex max-h-[inherit] w-[min(22rem,calc(100vw-2rem))] flex-col gap-2.5 overflow-hidden rounded-xl px-3.5 py-3 text-foreground text-sm',
          'shadow-[inset_0_1px_0_var(--glass-highlight),0_10px_30px_-10px_var(--glass-shadow)]!',
          // As a hint grows out of its trigger; reduced motion keeps the fade.
          'fade-in-0 animate-in duration-200 ease-(--ease-emphasized)',
          'motion-safe:zoom-in-95 motion-safe:data-[side=right]:slide-in-from-left-[2px] motion-safe:data-[side=left]:slide-in-from-right-[2px]',
          side === 'left' ? 'origin-bottom-right' : 'origin-bottom-left',
        )}
      >
        <QuietModeHeading mode={mode} />
        <QuietModeQueueBody mode={mode} queue={queue} />
      </div>
    </div>,
    document.body,
  );
}

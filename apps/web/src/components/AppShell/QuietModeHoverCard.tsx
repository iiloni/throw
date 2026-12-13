import { Capacitor } from '@capacitor/core';
import { autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react';
import type { WebhookChangeType, WebhookQueued, WebhookQueuedSubject } from '@throw/shared';
import { WebhookOff } from 'lucide-react';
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
import { formatTime } from '@/lib/clock';
import { cn } from '@/lib/utils';
import { type QuietModeQueue, quietModeHint, useQuietModeQueue } from '@/lib/webhookQuietMode';

/** As long as a hint waits (TooltipProvider), so passing down the rail does not flash it. */
const OPEN_DELAY = 300;
const CLOSE_DELAY = 120;
/** Webhooks listed before the rest are only counted, so the card fits beside the rail's foot. */
export const MAX_LISTED_WEBHOOKS = 4;

const finePointer = () =>
  typeof window !== 'undefined' && window.matchMedia('(hover: hover) and (pointer: fine)').matches;

type Mode = { quiet: boolean; since: string | null; usable: boolean };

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
      if (event.key === 'Escape') setOpen(false);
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
  queue: QuietModeQueue & { offline: boolean };
}) {
  const { refs, floatingStyles, placement } = useFloating({
    elements: { reference: anchor },
    placement: 'right-end',
    middleware: [offset(10), flip({ padding: 8 }), shift({ padding: 8 })],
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
          'glass-thick flex w-[min(20rem,calc(100vw-2rem))] flex-col gap-2.5 rounded-xl px-3.5 py-3 text-foreground text-sm',
          'shadow-[inset_0_1px_0_var(--glass-highlight),0_10px_30px_-10px_var(--glass-shadow)]!',
          // As a hint grows out of its trigger; reduced motion keeps the fade.
          'fade-in-0 animate-in duration-200 ease-(--ease-emphasized)',
          'motion-safe:zoom-in-95 motion-safe:data-[side=right]:slide-in-from-left-[2px] motion-safe:data-[side=left]:slide-in-from-right-[2px]',
          side === 'left' ? 'origin-bottom-right' : 'origin-bottom-left',
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span data-color="amber" className="flex shrink-0 text-tint-accent">
            <WebhookOff aria-hidden className="size-4" />
          </span>
          <span className="font-medium">Quiet mode on</span>
          {mode.since && (
            <span className="ml-auto shrink-0 text-muted-foreground text-xs tabular-nums">
              since {formatTime(new Date(mode.since))}
            </span>
          )}
        </div>
        <QueueBody mode={mode} queue={queue} />
      </div>
    </div>,
    document.body,
  );
}

function QueueBody({ mode, queue }: { mode: Mode; queue: QuietModeQueue & { offline: boolean } }) {
  const { queued } = queue;
  const note = (text: string) => <p className="text-muted-foreground text-xs">{text}</p>;
  if (queue.unsupported) return note(quietModeHint(true, mode.usable));
  if (!queued) {
    if (queue.offline) return note('Offline. Reconnect to see what is waiting and to turn it off.');
    if (queue.failed) return note('What is waiting could not be checked. Try again in a moment.');
    return note('Checking what is waiting…');
  }
  const footer = queue.offline
    ? 'Offline: this is what was waiting when last checked. Reconnect to turn it off.'
    : queue.failed
      ? 'This may be out of date: it could not be checked again.'
      : null;
  if (queued.deliveries === 0)
    return (
      <>
        {note('Nothing queued yet. Changes your webhooks follow wait here until you turn it off.')}
        {footer && note(footer)}
      </>
    );
  return (
    <>
      <p className="text-muted-foreground text-xs" data-queued-total="">
        {queuedSummary(queued)}
      </p>
      <QueuedWebhooks queued={queued} />
      {footer && note(footer)}
    </>
  );
}

/** The card's lead line, with what turning it off sends. */
export function queuedSummary(queued: WebhookQueued) {
  const count = queued.deliveries;
  return `${count} ${count === 1 ? 'delivery sends' : 'deliveries send'} when you turn it off.`;
}

function QueuedWebhooks({ queued }: { queued: WebhookQueued }) {
  const listed = queued.webhooks.slice(0, MAX_LISTED_WEBHOOKS);
  const more = queued.webhooks.length - listed.length;
  return (
    <div className="flex flex-col gap-2.5">
      {listed.map((webhook) => (
        <section key={webhook.id} aria-label={webhook.name} className="flex flex-col gap-1">
          <div className="flex min-w-0 items-baseline gap-2 text-xs">
            <span className="min-w-0 truncate font-medium">{webhook.name}</span>
            <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">
              {webhook.deliveries}
            </span>
          </div>
          <ul className="flex flex-col gap-0.5">
            {webhook.subjects.map((subject) => (
              <SubjectRow key={subjectKey(subject)} subject={subject} />
            ))}
          </ul>
          {(webhook.moreSubjects > 0 || webhook.retrying > 0) && (
            <p className="text-muted-foreground text-xs">
              {[
                webhook.moreSubjects > 0 && `and ${webhook.moreSubjects} more`,
                webhook.retrying > 0 && `${webhook.retrying} retrying on schedule`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </section>
      ))}
      {more > 0 && (
        <p className="text-muted-foreground text-xs">
          and {more} more {more === 1 ? 'webhook' : 'webhooks'}
        </p>
      )}
    </div>
  );
}

const subjectKey = (subject: WebhookQueuedSubject) =>
  subject.kind === 'task' ? subject.taskId : `structure:${subject.projectId ?? ''}`;

const CHANGE_WORDS: Record<Exclude<WebhookChangeType, 'comments' | 'structure'>, string> = {
  created: 'New',
  moved: 'Moved',
  edited: 'Edited',
  github: 'GitHub',
  deleted: 'Deleted',
};

/** The kinds of change waiting for a task, in a few words: "New · 2 comments". */
export function changeWords(subject: Extract<WebhookQueuedSubject, { kind: 'task' }>) {
  const words = subject.changeTypes.flatMap((type) =>
    type === 'comments' || type === 'structure' ? [] : [CHANGE_WORDS[type]],
  );
  if (subject.comments)
    words.push(`${subject.comments} ${subject.comments === 1 ? 'comment' : 'comments'}`);
  return words.join(' · ');
}

function SubjectRow({ subject }: { subject: WebhookQueuedSubject }) {
  const key = subject.kind === 'task' ? subject.taskKey : subject.projectKey;
  // A project's setup (its statuses, tags or settings) folds into one delivery per project.
  const name =
    subject.kind === 'task'
      ? (subject.title ?? 'Deleted task')
      : (subject.projectName ?? (subject.projectId ? 'Deleted project' : 'Workspace'));
  const words = subject.kind === 'task' ? changeWords(subject) : 'Setup';
  return (
    <li className="flex min-w-0 items-baseline gap-2 text-xs">
      {key && <span className="shrink-0 font-medium tabular-nums">{key}</span>}
      <span
        className={cn(
          'min-w-0 flex-1 truncate',
          subject.kind === 'task' && !subject.title && 'text-muted-foreground italic',
        )}
      >
        {name}
      </span>
      {words && <span className="shrink-0 text-muted-foreground">{words}</span>}
    </li>
  );
}

import { Capacitor } from '@capacitor/core';
import { autoUpdate, flip, offset, shift, size, useFloating } from '@floating-ui/react';
import type {
  ActivityChange,
  WebhookQueued,
  WebhookQueuedChange,
  WebhookQueuedSubject,
} from '@throw/shared';
import { MessageSquare, RotateCw, Settings2, Webhook, WebhookOff } from 'lucide-react';
import { Slot } from 'radix-ui';
import {
  type FocusEvent,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
  changedLine,
  changeLine,
  type HistoryContext,
  type HistoryLine,
  leadLine,
} from '@/components/TaskDetails/history';
import { HistoryLineText, HistoryNode } from '@/components/TaskDetails/TaskHistory';
import { formatTime } from '@/lib/clock';
import { useProjects, useStatuses, useTasks } from '@/lib/collections';
import { cn } from '@/lib/utils';
import { type QuietModeQueue, quietModeHint, useQuietModeQueue } from '@/lib/webhookQuietMode';

/** As long as a hint waits (TooltipProvider), so passing down the rail does not flash it. */
const OPEN_DELAY = 300;
const CLOSE_DELAY = 120;
/**
 * Tiles drawn across all webhooks before the rest are only counted, so the card fits beside the
 * rail's foot. Each listed webhook shows at least one.
 */
export const MAX_LISTED_SUBJECTS = 5;
/** Lines a tile tells before the rest of its changes are counted. */
export const MAX_TILE_LINES = 3;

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
  queue: QuietModeQueue & { offline: boolean };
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

/**
 * The card's lead line: what turning it off sends at once, and apart from it the retries,
 * which keep their own schedule (`setQuietMode` makes only unattempted deliveries due).
 */
export function queuedSummary(queued: WebhookQueued) {
  const retrying = queued.webhooks.reduce((sum, webhook) => sum + webhook.retrying, 0);
  const now = queued.deliveries - retrying;
  const sends = now
    ? `${now} ${now === 1 ? 'delivery sends' : 'deliveries send'} when you turn it off.`
    : 'Nothing sends at once when you turn it off.';
  if (!retrying) return sends;
  return `${sends} ${retrying === 1 ? '1 retry keeps its' : `${retrying} retries keep their`} schedule.`;
}

/** The webhooks and their tiles that fit the card, and what is only counted. */
export function listedSubjects(queued: WebhookQueued) {
  let room = MAX_LISTED_SUBJECTS;
  const listed: {
    webhook: WebhookQueued['webhooks'][number];
    shown: WebhookQueuedSubject[];
    more: number;
  }[] = [];
  for (const webhook of queued.webhooks) {
    if (room <= 0) break;
    const shown = webhook.subjects.slice(0, room);
    room -= shown.length;
    listed.push({
      webhook,
      shown,
      more: webhook.moreSubjects + webhook.subjects.length - shown.length,
    });
  }
  return { listed, moreWebhooks: queued.webhooks.length - listed.length };
}

function QueuedWebhooks({ queued }: { queued: WebhookQueued }) {
  const { listed, moreWebhooks } = listedSubjects(queued);
  const contextOf = useHistoryContexts();
  return (
    <div className="flex flex-col gap-3">
      {listed.map(({ webhook, shown, more }) => (
        <section key={webhook.id} aria-label={webhook.name} className="flex flex-col gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <Webhook aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 truncate font-medium">{webhook.name}</span>
            <span className="ml-auto shrink-0 rounded-full bg-foreground/[0.08] px-1.5 font-medium text-[0.6875rem] text-muted-foreground tabular-nums">
              {webhook.deliveries}
              <span className="sr-only"> waiting</span>
            </span>
          </div>
          <ul className="flex flex-col gap-1">
            {shown.map((subject) => (
              <SubjectTile key={subjectKey(subject)} subject={subject} contextOf={contextOf} />
            ))}
          </ul>
          {(more > 0 || webhook.retrying > 0) && (
            <p className="px-1 text-muted-foreground text-xs">
              {[
                more > 0 && `and ${more} more`,
                webhook.retrying > 0 && `${webhook.retrying} retrying on schedule`,
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
          )}
        </section>
      ))}
      {moreWebhooks > 0 && (
        <p className="text-muted-foreground text-xs">
          and {moreWebhooks} more {moreWebhooks === 1 ? 'webhook' : 'webhooks'}
        </p>
      )}
    </div>
  );
}

const subjectKey = (subject: WebhookQueuedSubject) =>
  subject.kind === 'task' ? subject.taskId : `structure:${subject.projectId ?? ''}`;

/**
 * How the History rail names a task's values here: its project's priority names, and its
 * statuses' glyphs, from what the device has synced. A parent is named as the server named it.
 */
function useHistoryContexts() {
  const { projects } = useProjects();
  const { statuses } = useStatuses();
  const { tasks } = useTasks();
  return useMemo(() => {
    const statusById = new Map(statuses.map((status) => [status.id, status]));
    const projectById = new Map(projects.map((project) => [project.id, project]));
    const taskById = new Map(tasks.map((task) => [task.id, task]));
    return (taskId: string, names: ReadonlyMap<string, string>): HistoryContext => {
      const projectId = taskById.get(taskId)?.projectId;
      return {
        priorityNames: (projectId && projectById.get(projectId)?.priorityNames) || [],
        parentName: (id) => names.get(id),
        status: (id) => statusById.get(id),
      };
    };
  }, [projects, statuses, tasks]);
}

type ContextOf = ReturnType<typeof useHistoryContexts>;

/** A waiting change as the activity log item it will read as once sent. */
export function queuedLine(change: WebhookQueuedChange, context: HistoryContext): HistoryLine {
  if (!change.valued) return changedLine(change.relationId ? 'github' : change.field);
  const { valued: _valued, ...item } = change;
  return changeLine({ ...item, applied: true } satisfies ActivityChange, context);
}

/** What a task's waiting deliveries will say, as its History tab says what happened. */
export function subjectLines(
  subject: Extract<WebhookQueuedSubject, { kind: 'task' }>,
  context: HistoryContext,
): HistoryLine[] {
  if (subject.deleted) return [{ kind: 'trash', label: 'Deleted' }];
  const created: HistoryLine[] = subject.created
    ? [
        subject.created.statusName
          ? { kind: 'created', label: 'Created in', to: subject.created.statusName }
          : { kind: 'created', label: 'Created' },
      ]
    : [];
  return [...created, ...subject.changes.map((change) => queuedLine(change, context))];
}

/** The names the server gave a subject's values, for a parent the History rail looks up. */
function namesOf(subject: Extract<WebhookQueuedSubject, { kind: 'task' }>) {
  const names = new Map<string, string>();
  for (const change of subject.changes)
    if (change.field === 'parentId') {
      if (typeof change.previous === 'string' && change.previousName)
        names.set(change.previous, change.previousName);
      if (typeof change.requested === 'string' && change.requestedName)
        names.set(change.requested, change.requestedName);
    }
  return names;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The node a tile without a change of its own wears: its comments, or its project's setup. */
function PlainNode({ icon: Icon }: { icon: typeof MessageSquare }) {
  return (
    <span
      aria-hidden
      className="flex size-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] text-muted-foreground [&_svg]:size-3.5"
    >
      <Icon />
    </span>
  );
}

function SubjectTile({
  subject,
  contextOf,
}: {
  subject: WebhookQueuedSubject;
  contextOf: ContextOf;
}) {
  if (subject.kind === 'structure') {
    const name = subject.projectName ?? (subject.projectId ? 'Deleted project' : 'Workspace');
    return (
      <Tile
        label={[subject.projectKey, name].filter(Boolean).join(' ')}
        node={<PlainNode icon={Settings2} />}
      >
        <p className="font-medium text-foreground text-xs leading-5">
          {subject.projectKey ?? name}
        </p>
        <p>{subject.projectKey ? `${name} setup changed` : 'Setup changed'}</p>
      </Tile>
    );
  }
  const context = contextOf(subject.taskId, namesOf(subject));
  const told = subjectLines(subject, context);
  const lines = told.slice(0, MAX_TILE_LINES);
  const more = told.length - lines.length + subject.moreChanges;
  const key = subject.taskKey ?? 'Deleted task';
  return (
    <Tile
      label={key}
      node={
        lines.length ? (
          <HistoryNode line={leadLine(told)} context={context} />
        ) : (
          <PlainNode icon={subject.comments ? MessageSquare : RotateCw} />
        )
      }
    >
      <p className="font-medium text-foreground text-xs tabular-nums leading-5">{key}</p>
      {lines.map((line, index) => (
        // A subject's lines keep the order the server told them in.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <HistoryLineText key={index} line={line} />
      ))}
      {subject.comments > 0 && <p>{plural(subject.comments, 'comment', 'comments')}</p>}
      {subject.retrying > 0 && (
        <p>
          {subject.retrying === 1
            ? '1 retry on its own schedule'
            : `${subject.retrying} retries on their own schedule`}
        </p>
      )}
      {more > 0 && (
        <p className="text-xs leading-5">and {plural(more, 'more change', 'more changes')}</p>
      )}
    </Tile>
  );
}

/** One queued task or project setup, laid out as an entry of the History rail. */
function Tile({
  label,
  node,
  children,
}: {
  label: string;
  node: ReactElement;
  children: ReactNode;
}) {
  return (
    <li
      aria-label={label}
      data-queued-subject=""
      className="flex min-w-0 gap-2.5 rounded-lg bg-foreground/[0.05] px-2.5 py-2 text-[0.8125rem] text-muted-foreground leading-6"
    >
      <span className="pt-0.5">{node}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

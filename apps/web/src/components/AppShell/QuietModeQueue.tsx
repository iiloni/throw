import type {
  ActivityChange,
  WebhookQueued,
  WebhookQueuedChange,
  WebhookQueuedSubject,
} from '@throw/shared';
import { MessageSquare, RotateCw, Settings2, Webhook, WebhookOff } from 'lucide-react';
import { type ReactElement, type ReactNode, useMemo } from 'react';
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
import { type QuietModeQueue, quietModeHint } from '@/lib/webhookQuietMode';

/**
 * What quiet mode holds (THR-253), as the rail's hover card and the phone switcher's Queued
 * webhooks view (THR-271) both tell it: grouped by webhook, each task by its key and its net
 * changes as History lines.
 */

/**
 * Tiles the hover card draws across all webhooks before the rest are only counted, so it fits
 * beside the rail's foot. Each listed webhook shows at least one. The switcher's view scrolls,
 * so it lists all the server sent.
 */
export const MAX_LISTED_SUBJECTS = 5;
/** Lines a tile tells before the rest of its changes are counted. */
export const MAX_TILE_LINES = 3;

export type QuietModeState = { quiet: boolean; since: string | null; usable: boolean };
export type QuietModeQueueView = QuietModeQueue & { offline: boolean };

/** Quiet mode's mark, and since when it has been on. */
export function QuietModeHeading({ mode }: { mode: QuietModeState }) {
  return (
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
  );
}

/**
 * What is waiting, or why it cannot be told: checking, offline, failed or an older server.
 * `limit` caps the tiles across webhooks.
 */
export function QuietModeQueueBody({
  mode,
  queue,
  limit = MAX_LISTED_SUBJECTS,
}: {
  mode: QuietModeState;
  queue: QuietModeQueueView;
  limit?: number;
}) {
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
      <QueuedWebhooks queued={queued} limit={limit} />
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

/** The webhooks and their tiles that fit `limit`, and what is only counted. */
export function listedSubjects(queued: WebhookQueued, limit = MAX_LISTED_SUBJECTS) {
  let room = limit;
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

function QueuedWebhooks({ queued, limit }: { queued: WebhookQueued; limit: number }) {
  const { listed, moreWebhooks } = listedSubjects(queued, limit);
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

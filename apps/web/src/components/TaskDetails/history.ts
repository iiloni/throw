import {
  type ActivityChange,
  type ActivityEntry,
  type Priority,
  priorityName,
  prioritySchema,
  type Status,
  sizeLabel,
  sizeSchema,
  type TaskRelationRole,
} from '@throw/shared';
import type { GithubTone } from '@/lib/githubLinks';

export type HistoryContext = {
  priorityNames: readonly string[];
  parentName: (id: string) => string | undefined;
  /** A status as it is now, for its glyph. One deleted since has none. */
  status: (id: string) => Pick<Status, 'category' | 'color'> | undefined;
};

/** What a line is about, which picks its mark on the timeline. */
export type HistoryKind =
  | 'created'
  | 'title'
  | 'description'
  | 'status'
  | 'priority'
  | 'size'
  | 'parent'
  | 'tag'
  | 'relation'
  | 'unlink'
  | 'pull'
  | 'merge'
  | 'trash'
  | 'restore'
  | 'order'
  | 'field';

/** One change, in as few words as tell it: a field's label and what it went from and to. */
export type HistoryLine = {
  kind: HistoryKind;
  label: string;
  /** What the label is about, when that is not the value: a linked pull request or issue. */
  subject?: string;
  from?: string;
  to?: string;
  /** Tags added and removed by the same write. */
  items?: { added: boolean; name: string }[];
  /** Plain words, for what has no values to show. */
  note?: string;
  /** Not applied (ADR 0005): `to` is what was wanted, beside what stood and why. */
  refused?: { kept?: string; reason: string };
  statusId?: string;
  priority?: Priority;
  /** GitHub's color for the state in `to`. */
  tone?: GithubTone;
};

const NONE = 'None';
const text = (value: unknown) => (typeof value === 'string' ? value : 'Unknown value');
const unchanged = (change: ActivityChange) =>
  change.applied && change.previous === change.requested;

const fields: Record<string, { kind: HistoryKind; label: string }> = {
  title: { kind: 'title', label: 'Title' },
  statusId: { kind: 'status', label: 'Status' },
  priority: { kind: 'priority', label: 'Priority' },
  size: { kind: 'size', label: 'Size' },
  parentId: { kind: 'parent', label: 'Parent' },
  primaryTagId: { kind: 'tag', label: 'Primary tag' },
  secondaryTags: { kind: 'tag', label: 'Tags' },
  description: { kind: 'description', label: 'Description' },
  trashed: { kind: 'trash', label: 'Trash' },
  position: { kind: 'order', label: 'Order' },
};

function value(change: ActivityChange, requested: boolean, context: HistoryContext): string {
  const raw = requested ? change.requested : change.previous;
  const name = requested ? change.requestedName : change.previousName;
  switch (change.field) {
    case 'title':
      return raw === '' ? 'Untitled' : text(raw);
    case 'statusId':
      return name || 'Unavailable status';
    case 'priority': {
      const rank = prioritySchema.safeParse(raw);
      return rank.success ? priorityName(context.priorityNames, rank.data) : 'Unknown priority';
    }
    case 'size': {
      const size = sizeSchema.safeParse(raw);
      return size.success ? sizeLabel(size.data) : raw === null ? NONE : 'Unknown size';
    }
    case 'parentId':
      return raw === null ? NONE : (context.parentName(text(raw)) ?? 'Unavailable parent');
    case 'primaryTagId':
    case 'secondaryTags':
      return raw === null ? NONE : name || 'Unavailable tag';
    case 'description':
      return requested ? 'your description' : 'the existing description';
    case 'trashed':
      return raw ? 'in the trash' : 'out of the trash';
    default:
      return typeof raw === 'string' || typeof raw === 'number'
        ? String(raw)
        : 'the existing value';
  }
}

const relationAdded: Record<TaskRelationRole, string> = {
  blocks: 'Blocks',
  blocked_by: 'Blocked by',
  duplicates: 'Duplicate of',
  duplicated_by: 'Duplicated by',
  relates_to: 'Related to',
};
const relationRemoved: Record<TaskRelationRole, string> = {
  blocks: 'No longer blocks',
  blocked_by: 'No longer blocked by',
  duplicates: 'No longer a duplicate of',
  duplicated_by: 'No longer duplicated by',
  relates_to: 'Unlinked from',
};

const githubStates = {
  draft: { label: 'Draft', tone: 'gray' },
  open: { label: 'Open', tone: 'green' },
  merged: { label: 'Merged', tone: 'violet' },
  closed: { label: 'Closed', tone: 'gray' },
} as const satisfies Record<string, { label: string; tone: GithubTone }>;

/** A pull request or issue as the log names it, such as `iiloni/throw#12 (merged)`. */
function githubItem(name: string | null | undefined) {
  const match = /^(\S+#\d+) \((draft|open|merged|closed)\)$/.exec(name ?? '');
  if (!match) return null;
  return { reference: match[1]!, state: match[2] as keyof typeof githubStates };
}

function relationLine(change: ActivityChange): HistoryLine {
  const added = change.requested !== null;
  if (!change.relation) {
    const before = githubItem(change.previousName);
    const after = githubItem(change.requestedName);
    if (!added && before) return { kind: 'unlink', label: 'Unlinked', subject: before.reference };
    if (after) {
      const { label, tone } = githubStates[after.state];
      // The log does not say pull request or issue, but only a pull request is drafted or merged.
      const states = [before?.state, after.state];
      const kind =
        after.state === 'merged'
          ? 'merge'
          : states.some((state) => state === 'draft' || state === 'merged')
            ? 'pull'
            : 'relation';
      const subject = after.reference;
      return before
        ? { kind, label: '', subject, from: githubStates[before.state].label, to: label, tone }
        : { kind, label: 'Linked', subject, to: label, tone };
    }
  }
  const other = (added ? change.requestedName : change.previousName) || 'a task';
  const role = change.relation ?? 'relates_to';
  return added
    ? { kind: 'relation', label: relationAdded[role], to: other }
    : { kind: 'unlink', label: relationRemoved[role], subject: other };
}

function unchangedNote(change: ActivityChange, wanted: string) {
  switch (change.field) {
    case 'description':
      return 'Already up to date';
    case 'secondaryTags':
      return change.requested === null ? 'Already removed' : `Already had ${wanted}`;
    default:
      return `Already ${wanted === NONE ? 'none' : wanted}`;
  }
}

export function changeLine(change: ActivityChange, context: HistoryContext): HistoryLine {
  if (change.field === 'relations') return relationLine(change);
  const base: HistoryLine = { ...(fields[change.field] ?? { kind: 'field', label: 'Task field' }) };
  const wanted = value(change, true, context);
  const stood = value(change, false, context);
  if (change.field === 'statusId' && change.applied && typeof change.requested === 'string')
    base.statusId = change.requested;
  if (change.field === 'priority') {
    const rank = prioritySchema.safeParse(change.requested);
    if (rank.success) base.priority = rank.data;
  }
  if (!change.applied) {
    const reason = change.reason === 'stale' ? 'changed before this synced' : 'no longer valid';
    if (change.field === 'position') return { ...base, refused: { reason } };
    const refused = { kept: stood === NONE ? 'none' : stood, reason };
    if (change.field === 'description') return { ...base, refused };
    if (change.field === 'secondaryTags' && change.requested === null)
      return { ...base, to: `Remove ${change.previousName || 'tag'}`, refused };
    if (change.field === 'trashed')
      return { ...base, to: change.requested ? 'Move to trash' : 'Restore', refused };
    return { ...base, to: wanted, refused };
  }
  if (change.field === 'position') return { ...base, label: 'Reordered' };
  if (change.reason === 'replaced')
    return { ...base, note: `Requested status unavailable, used ${wanted}` };
  if (unchanged(change)) return { ...base, note: unchangedNote(change, wanted) };
  switch (change.field) {
    case 'description':
      return { ...base, label: 'Description edited' };
    case 'trashed':
      return change.requested
        ? { ...base, label: 'Moved to trash' }
        : { ...base, kind: 'restore', label: 'Restored from trash' };
    // Said as what happened to the task: it became a subtask, a task again, or moved.
    case 'parentId':
      if (change.previous === null) return { ...base, label: 'Made a subtask of', to: wanted };
      if (change.requested === null)
        return { ...base, label: 'Promoted from a subtask of', subject: stood };
      return { ...base, label: 'Moved under', from: stood, to: wanted };
    case 'secondaryTags':
      return {
        ...base,
        items: [
          change.requested === null ? { added: false, name: stood } : { added: true, name: wanted },
        ],
      };
    default:
      if (!fields[change.field]) return { ...base, label: 'Task field changed' };
      // Set from nothing: there is no value to come from.
      return change.previous === null
        ? { ...base, to: wanted }
        : { ...base, from: stood, to: wanted };
  }
}

/**
 * A field said to have changed without values to show, as quiet mode's preview tells one
 * (THR-253): a description, whose text it never reads, or a field named without values.
 */
export function changedLine(field: string): HistoryLine {
  if (field === 'description') return { kind: 'description', label: 'Description edited' };
  if (field === 'relations') return { kind: 'relation', label: 'Links changed' };
  if (field === 'github') return { kind: 'pull', label: 'GitHub link updated' };
  const known = fields[field];
  return known
    ? { kind: known.kind, label: `${known.label} changed` }
    : { kind: 'field', label: 'Task field changed' };
}

/** One line per field of a write, its tags together. Nothing refused is ever folded away. */
export function entryLines(entry: ActivityEntry, context: HistoryContext): HistoryLine[] {
  if (entry.kind === 'created') {
    const status = entry.changes.find((change) => change.field === 'statusId' && change.applied);
    const line = status && changeLine(status, context);
    return [
      status
        ? {
            kind: 'created',
            label: 'Created in',
            to: value(status, true, context),
            statusId: line?.statusId,
          }
        : { kind: 'created', label: 'Created' },
      ...entry.changes
        .filter((change) => !change.applied || change.reason === 'replaced')
        .map((change) => changeLine(change, context)),
    ];
  }
  const statusChanged = entry.changes.some(
    (change) => change.field === 'statusId' && change.applied && !unchanged(change),
  );
  const lines: HistoryLine[] = [];
  for (const change of entry.changes) {
    // A move between columns lands somewhere in the new one, which is not news of its own.
    if (change.field === 'position' && change.applied && statusChanged) continue;
    const line = changeLine(change, context);
    const tags = line.items && lines.find((other) => other.items);
    if (tags) tags.items = [...tags.items!, ...line.items!];
    else lines.push(line);
  }
  return lines;
}

const LEADING: readonly HistoryKind[] = ['created', 'trash', 'restore', 'status'];

/** The line a write is marked by: a refusal first, then what most changes the task's course. */
export function leadLine(lines: readonly HistoryLine[]): HistoryLine | undefined {
  return (
    lines.find((line) => line.refused) ??
    LEADING.map((kind) => lines.find((line) => line.kind === kind)).find(Boolean) ??
    lines[0]
  );
}

/**
 * What a change was made through: the GitHub integration, whose changes have no user
 * (ADR 0017), or an MCP token (ADR 0014). Null for one made in the app.
 */
export function entrySource(
  entry: Pick<ActivityEntry, 'userId' | 'viaTokenName'>,
  agentName?: string,
) {
  if (!entry.viaTokenName) return null;
  const github = entry.userId === null && entry.viaTokenName === 'GitHub';
  if (github) return { kind: 'github' as const, name: entry.viaTokenName };
  // An agent's change names the agent (THR-201), and the token it came through when that
  // is named otherwise.
  const name =
    agentName && agentName !== entry.viaTokenName
      ? `${agentName} (${entry.viaTokenName})`
      : (agentName ?? entry.viaTokenName);
  return { kind: 'token' as const, name };
}

/** Entries newest first, under the day the server received them. Takes them oldest first. */
export function historyDays(entries: readonly ActivityEntry[]) {
  const days: { key: string; at: string; entries: ActivityEntry[] }[] = [];
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const key = new Date(entry.createdAt).toDateString();
    const day = days.at(-1);
    if (day?.key === key) day.entries.push(entry);
    else days.push({ key, at: entry.createdAt, entries: [entry] });
  }
  return days;
}

export { hasCommentText } from '@throw/shared';

// Made once: `toLocaleString` builds a formatter on every call, and a long history formats
// each of its entries as the task opens.
const formats = new Map<string, Intl.DateTimeFormat>();
function format(options: Intl.DateTimeFormatOptions) {
  const key = JSON.stringify(options);
  let made = formats.get(key);
  if (!made) {
    made = new Intl.DateTimeFormat(undefined, options);
    formats.set(key, made);
  }
  return made;
}

/** A time in full, to the minute. */
export function fullTime(at: string) {
  return format({ dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at));
}

/** The clock time, for a place that already says the day. */
export function clockTime(at: string) {
  return format({ timeStyle: 'short' }).format(new Date(at));
}

/** A day by name while it is near, then its date, with the year once it is not this one. */
export function dayLabel(at: string, now = new Date()) {
  const date = new Date(at);
  if (date.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return format(
    date.getFullYear() === now.getFullYear()
      ? { weekday: 'short', month: 'short', day: 'numeric' }
      : { dateStyle: 'medium' },
  ).format(date);
}

/** As much of the time as tells it apart: today's are clock times, this year's leave out the year. */
export function shortTime(at: string, now = new Date()) {
  const date = new Date(at);
  if (date.toDateString() === now.toDateString())
    return format({ timeStyle: 'short' }).format(date);
  return format(
    date.getFullYear() === now.getFullYear()
      ? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }
      : { dateStyle: 'medium' },
  ).format(date);
}

const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'short' });

/**
 * How long ago, for the last few hours, where a clock time makes the reader do the sum; past
 * that, or for a clock running behind the server, `shortTime`.
 */
export function relativeTime(at: string, now = new Date()) {
  const seconds = (now.getTime() - new Date(at).getTime()) / 1000;
  if (seconds < -60 || seconds >= 6 * 3600) return shortTime(at, now);
  if (seconds < 60) return 'Just now';
  if (seconds < 3600) return relative.format(-Math.floor(seconds / 60), 'minute');
  return relative.format(-Math.floor(seconds / 3600), 'hour');
}

/** When `relativeTime` next reads differently, in milliseconds, or null once it no longer will. */
export function relativeTimeChange(at: string, now = new Date()) {
  const elapsed = now.getTime() - new Date(at).getTime();
  if (elapsed >= 6 * 3600_000) return null;
  const step = elapsed < 3600_000 ? 60_000 : 3600_000;
  return step - (((elapsed % step) + step) % step);
}

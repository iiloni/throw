import { isDeepStrictEqual } from 'node:util';
import type { WebhookChangeType, WebhookEvent, WebhookPayload } from '@throw/shared';
import type { FieldValue, WebhookFold } from './fold';

/**
 * Webhook filters (THR-165, ADR 0015): which kinds of change, which of its project's statuses
 * and which sources a webhook follows. Pure, so `enqueue.ts` and `fold.ts` agree on what a change
 * is and on what a filtered webhook is told about it.
 */

const MOVE_FIELDS = new Set(['statusId', 'position']);

/** The kind of change a task field is, when no value says more. */
export const typeOfField = (field: string): WebhookChangeType =>
  MOVE_FIELDS.has(field) ? 'moved' : 'edited';

/** The kind of change one value a task change set is: a GitHub link's is `github`. */
export const typeOfValue = (value: Pick<FieldValue, 'key' | 'field'>): WebhookChangeType =>
  value.key.startsWith('github:') ? 'github' : typeOfField(value.field);

/** The kind of change an event is, apart from task updates, which are each kind they contain. */
export function typeOfEvent(event: WebhookEvent): WebhookChangeType | null {
  if (event === 'task.created') return 'created';
  if (event === 'task.deleted') return 'deleted';
  if (event === 'structure.updated') return 'structure';
  if (event.startsWith('comment.')) return 'comments';
  return null;
}

const unique = <T>(items: readonly T[]) => [...new Set(items)];

/** The change as it is announced to a webhook, narrowed to the kinds it follows. */
export type ChangeView = {
  /** The kinds of change it contains. */
  types: WebhookChangeType[];
  kind: string;
  changedFields?: string[];
  statusTo?: WebhookPayload['statusTo'];
  values?: FieldValue[];
};

type Viewed = {
  event: WebhookEvent;
  kind: string;
  changedFields?: string[];
  statusTo?: WebhookPayload['statusTo'];
};

/**
 * What a webhook that follows `filter` (null: every kind) is told about a change, or null when
 * it follows none of it. A task update is narrowed to the fields of the kinds it follows, so a
 * webhook that follows moves alone is told of the status a GitHub rule set, not the pull request
 * link that came with it, and a quiet window folds and nets only those fields.
 */
export function viewOf(
  change: Viewed,
  values: readonly FieldValue[] | undefined,
  filter: readonly WebhookChangeType[] | null | undefined,
): ChangeView | null {
  const full = {
    kind: change.kind,
    ...(change.changedFields === undefined ? {} : { changedFields: change.changedFields }),
    ...(change.statusTo === undefined ? {} : { statusTo: change.statusTo }),
    ...(values === undefined ? {} : { values: [...values] }),
  };
  const event = typeOfEvent(change.event);
  if (event) return !filter || filter.includes(event) ? { types: [event], ...full } : null;
  if (change.event !== 'task.updated') return { types: [], ...full };

  const fields = change.changedFields ?? [];
  const valued = new Set(values?.map((value) => value.field));
  const types = (keep: (type: WebhookChangeType) => boolean) => {
    const kept = (values ?? []).filter((value) => keep(typeOfValue(value)));
    const keptFields = fields.filter((field) =>
      valued.has(field) ? kept.some((value) => value.field === field) : keep(typeOfField(field)),
    );
    return {
      kept,
      keptFields,
      types: unique([
        ...kept.map(typeOfValue),
        ...keptFields.filter((field) => !valued.has(field)).map(typeOfField),
      ]),
    };
  };
  if (!filter) return { types: types(() => true).types, ...full };
  const narrowed = types((type) => filter.includes(type));
  if (!narrowed.keptFields.length) return null;
  if (
    narrowed.keptFields.length === fields.length &&
    narrowed.kept.length === (values?.length ?? 0)
  )
    return { types: narrowed.types, ...full };
  const kind = narrowed.keptFields.every((field) => field === 'position')
    ? 'reordered'
    : (change.kind === 'trashed' || change.kind === 'restored') &&
        !narrowed.keptFields.includes('trashed')
      ? 'updated'
      : change.kind;
  return {
    types: narrowed.types,
    kind,
    changedFields: narrowed.keptFields,
    ...(change.statusTo !== undefined && narrowed.keptFields.includes('statusId')
      ? { statusTo: change.statusTo }
      : {}),
    ...(values === undefined ? {} : { values: narrowed.kept }),
  };
}

/** Every kind of change a change contains. */
export const changeTypesOf = (change: Viewed, values: readonly FieldValue[] | undefined) =>
  viewOf(change, values, null)?.types ?? [];

/**
 * The status a task was in before a change and after it: none before its creation, and the same
 * both sides for anything but a move. Null for what is not a task's (structure).
 */
export type TaskStatuses = { from: string | null; to: string | null };

/**
 * Whether a webhook's status filter lets a task change through: with none, always; otherwise
 * while the task is in a chosen status before the change or after it, so moving into one, out
 * of one and any change in between count. A change with no task, a structure change, passes.
 */
export function inStatuses(
  statusIds: readonly string[] | null | undefined,
  statuses: TaskStatuses | null | undefined,
) {
  if (!statusIds || !statuses) return true;
  return [statuses.from, statuses.to].some((id) => id !== null && statusIds.includes(id));
}

/**
 * The kinds of change a folded task delivery still announces: its event's, and those of the
 * fields whose net value changed. Read when a filter narrows, to drop what it no longer follows.
 */
export function foldTypes(event: WebhookEvent, fold: WebhookFold): WebhookChangeType[] {
  const own = typeOfEvent(event);
  if (event === 'task.deleted') return ['deleted'];
  return unique([
    ...(own ? [own] : []),
    ...Object.entries(fold.values)
      .filter(([, value]) => !isDeepStrictEqual(value.from, value.to))
      .map(([key, value]) => typeOfValue({ key, field: value.field })),
    ...fold.sticky.map(typeOfField),
  ]);
}

/** The statuses a delivery's task was in, as stored for narrowing: none for structure. */
export const statusIdsOf = (statuses: TaskStatuses | null | undefined) =>
  statuses ? unique([statuses.from, statuses.to].filter((id): id is string => id !== null)) : null;

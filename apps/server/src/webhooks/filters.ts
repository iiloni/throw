import { isDeepStrictEqual } from 'node:util';
import {
  WEBHOOK_CHANGE_TYPES,
  type WebhookChangeType,
  type WebhookEvent,
  type WebhookPayload,
} from '@throw/shared';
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

/** Only a status change has two endpoints. A creation or a reorder alone has none. */
export function statusIdsOf(status: Pick<FieldValue, 'from' | 'to'> | undefined) {
  return typeof status?.from === 'string' &&
    typeof status.to === 'string' &&
    status.from !== status.to
    ? [status.from, status.to]
    : null;
}

export function inStatuses(
  statusIds: readonly string[] | null | undefined,
  move: readonly string[] | null | undefined,
) {
  return !statusIds || !move || move.some((id) => statusIds.includes(id));
}

/** An excluded move takes its position with it, leaving any other kinds in the same write. */
export function typesFor(
  webhook: {
    changeTypes?: readonly WebhookChangeType[] | null;
    statusIds?: readonly string[] | null;
  },
  move: readonly string[] | null | undefined,
) {
  return inStatuses(webhook.statusIds, move)
    ? webhook.changeTypes
    : (webhook.changeTypes ?? WEBHOOK_CHANGE_TYPES).filter((type) => type !== 'moved');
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

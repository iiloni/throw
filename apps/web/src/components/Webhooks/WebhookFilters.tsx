import {
  WEBHOOK_CHANGE_TYPES,
  type Webhook,
  type WebhookChangeType,
  type WebhooksResponse,
} from '@throw/shared';
import { Check } from 'lucide-react';
import { useId } from 'react';
import { AnimatedHeight } from '@/components/AnimatedHeight/AnimatedHeight';
import { Switch } from '@/components/ui/switch';
import { haptics } from '@/lib/haptics';
import { cn } from '@/lib/utils';

type Status = WebhooksResponse['workspaces'][number]['projects'][number]['statuses'][number];

/** A webhook's filters (THR-165), as its form edits them. Null follows everything. */
export type FilterValue = Pick<Webhook, 'changeTypes' | 'statusIds' | 'ignoreIntegrationWrites'>;

export const noFilters: FilterValue = {
  changeTypes: null,
  statusIds: null,
  ignoreIntegrationWrites: false,
};

export const filtersOf = (webhook: Webhook): FilterValue => ({
  changeTypes: webhook.changeTypes,
  statusIds: webhook.statusIds,
  ignoreIntegrationWrites: webhook.ignoreIntegrationWrites,
});

export const CHANGE_TYPE_LABELS: Record<WebhookChangeType, string> = {
  created: 'New tasks',
  moved: 'Moves',
  edited: 'Edits',
  github: 'GitHub links',
  deleted: 'Deleted tasks',
  comments: 'Comments',
  structure: 'Project setup',
};

/** A quiet window in words: `30 seconds`, `2 minutes`, `1 min 30 s`. */
export function quietWindowLabel(seconds: number) {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (rest) return `${minutes} min ${rest} s`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** What keeps the filters from being saved, if anything. */
export function filterIssue(value: FilterValue) {
  if (value.changeTypes?.length === 0) return 'Choose at least one kind of change.';
  if (value.statusIds?.length === 0) return 'Choose at least one status.';
  return null;
}

const same = (a: readonly string[] | null, b: readonly string[] | null) =>
  a === b || (a !== null && b !== null && a.length === b.length && a.every((x) => b.includes(x)));

/** The filter fields that differ from a webhook's, for an update. */
export function changedFilters(value: FilterValue, webhook: Webhook): Partial<FilterValue> {
  return {
    ...(same(value.changeTypes, webhook.changeTypes) ? {} : { changeTypes: value.changeTypes }),
    ...(same(value.statusIds, webhook.statusIds) ? {} : { statusIds: value.statusIds }),
    ...(value.ignoreIntegrationWrites === webhook.ignoreIntegrationWrites
      ? {}
      : { ignoreIntegrationWrites: value.ignoreIntegrationWrites }),
  };
}

/** A webhook's filters in a few words for its row, or nothing when it follows everything. */
export function filterSummary(webhook: Webhook, statuses: readonly Status[]) {
  const parts: string[] = [];
  if (webhook.changeTypes) {
    const kinds = WEBHOOK_CHANGE_TYPES.filter((type) => webhook.changeTypes?.includes(type)).map(
      (type, index) => (index ? CHANGE_TYPE_LABELS[type].toLowerCase() : CHANGE_TYPE_LABELS[type]),
    );
    parts.push(kinds.join(', '));
  }
  if (webhook.statusIds) {
    const names = statuses
      .filter(({ id }) => webhook.statusIds?.includes(id))
      .map(({ name }) => name);
    parts.push(
      names.length === 0
        ? 'No status changes'
        : names.length <= 3
          ? `Moves to or from ${names.join(', ')}`
          : `Moves to or from ${names.length} statuses`,
    );
  }
  if (webhook.ignoreIntegrationWrites) parts.push('Skips GitHub');
  return parts.join(' · ');
}

function Chips<T extends string>({
  legend,
  options,
  chosen,
  onChange,
  disabled,
}: {
  legend: string;
  options: readonly { id: T; label: string }[];
  chosen: readonly T[];
  onChange: (chosen: T[]) => void;
  disabled: boolean;
}) {
  return (
    <fieldset disabled={disabled} className="m-0 min-w-0 border-0 p-0">
      <legend className="sr-only">{legend}</legend>
      <div className="flex flex-wrap gap-1.5 pt-1">
        {options.map((option) => {
          const on = chosen.includes(option.id);
          return (
            <label
              key={option.id}
              className={cn(
                'flex min-h-10 cursor-pointer select-none items-center gap-2 rounded-full px-3 text-sm transition-colors duration-200 has-[:disabled]:cursor-default has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/60',
                on
                  ? 'bg-foreground text-background'
                  : 'bg-foreground/[0.06] hover:bg-foreground/[0.09]',
              )}
            >
              <input
                type="checkbox"
                checked={on}
                onChange={() => {
                  haptics.selection();
                  onChange(
                    on
                      ? chosen.filter((id) => id !== option.id)
                      : options
                          .map(({ id }) => id)
                          .filter((id) => id === option.id || chosen.includes(id)),
                  );
                }}
                className="sr-only"
              />
              {on && <Check className="size-4 shrink-0" aria-hidden />}
              <span className="truncate">{option.label}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/**
 * "Every … / Only some …": a select that keeps a simple webhook simple, and opens a set of
 * chips once the user narrows it.
 */
function Narrowing<T extends string>({
  label,
  every,
  some,
  options,
  value,
  start,
  onChange,
  help,
  disabled,
}: {
  label: string;
  every: string;
  some: string;
  options: readonly { id: T; label: string }[];
  value: T[] | null;
  /** What narrowing starts with. */
  start: T[];
  onChange: (value: T[] | null) => void;
  help: string;
  disabled: boolean;
}) {
  const id = useId();
  const helpId = useId();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="font-medium text-sm">
        {label}
      </label>
      <select
        id={id}
        value={value ? 'some' : 'every'}
        onChange={(event) => onChange(event.target.value === 'some' ? start : null)}
        className="min-h-11 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"
        aria-describedby={helpId}
        disabled={disabled}
      >
        <option value="every">{every}</option>
        <option value="some">{some}</option>
      </select>
      <AnimatedHeight anchor="top">
        {value && (
          <Chips
            legend={label}
            options={options}
            chosen={value}
            onChange={onChange}
            disabled={disabled}
          />
        )}
      </AnimatedHeight>
      <p id={helpId} className="text-muted-foreground text-sm">
        {help}
      </p>
    </div>
  );
}

const kindOptions = WEBHOOK_CHANGE_TYPES.map((id) => ({ id, label: CHANGE_TYPE_LABELS[id] }));

/**
 * Which changes a webhook sends (THR-165): the kinds of change, its project's statuses and
 * whether GitHub's own writes count. Each starts at everything, so creating a webhook stays a
 * name and a URL. Not shown for an agent's mentions alone, which no filter narrows.
 */
export function WebhookFilters({
  value,
  onChange,
  project,
  statuses,
  agent,
  disabled,
}: {
  value: FilterValue;
  onChange: (value: FilterValue) => void;
  /** The webhook's project's name: statuses can be chosen only with one. */
  project: string | null;
  statuses: readonly Status[];
  /** The linked agent, whose mentions and replies the filters leave alone. */
  agent: string | null;
  disabled: boolean;
}) {
  const githubId = useId();
  const kinds = value.changeTypes;
  const issue = filterIssue(value);
  return (
    <>
      <Narrowing
        label="Changes"
        every="Every kind of change"
        some="Only some kinds"
        options={kindOptions}
        value={kinds}
        start={[...WEBHOOK_CHANGE_TYPES]}
        onChange={(changeTypes) => onChange({ ...value, changeTypes })}
        disabled={disabled}
        help={
          kinds
            ? `Moves change a task’s status or order; edits, its fields, tags, relations or trash; GitHub links, a linked pull request or issue.${agent ? ` Mentions of @${agent} and replies to it are sent whatever you choose.` : ''}`
            : 'Tasks, comments, GitHub links and project setup.'
        }
      />
      {project && statuses.length > 0 && (
        <Narrowing
          label="Status changes"
          every="Any status"
          some="Only some statuses"
          options={statuses.map(({ id, name }) => ({ id, label: name }))}
          value={value.statusIds}
          start={[]}
          onChange={(statusIds) => onChange({ ...value, statusIds })}
          disabled={disabled}
          help={
            value.statusIds
              ? 'Only moves into or out of a chosen status count. Other changes, including comments and edits, count in every status.'
              : `Moves between any statuses in ${project} count.`
          }
        />
      )}
      {issue && (
        <p role="status" className="text-destructive text-sm">
          {issue}
        </p>
      )}
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <label htmlFor={githubId} className="font-medium text-sm">
            Ignore GitHub writes
          </label>
          <p className="text-muted-foreground text-sm">
            Skip what GitHub changes: status rule moves and linked pull requests or issues.
          </p>
        </div>
        <Switch
          id={githubId}
          checked={value.ignoreIntegrationWrites}
          onCheckedChange={(ignoreIntegrationWrites) =>
            onChange({ ...value, ignoreIntegrationWrites })
          }
          disabled={disabled}
        />
      </div>
    </>
  );
}

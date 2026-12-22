import type { AgentChoice, AgentOption } from '@throw/shared';
import { useId } from 'react';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** What the picker holds: one of the agents by id, or `new` with the name typed for it. */
export type AgentPick = { choice: string; name: string };

export const NEW_AGENT = 'new';

export const initialAgentPick = (): AgentPick => ({ choice: NEW_AGENT, name: '' });

/**
 * The agent a pick sends: the chosen one, or the typed name, or the token's own name, which
 * joins the person's agent of that name or starts one.
 */
export function agentChoiceOf(pick: AgentPick, tokenName: string): AgentChoice {
  if (pick.choice !== NEW_AGENT) return { id: pick.choice };
  return { name: pick.name.trim() || tokenName.trim() };
}

/**
 * Which agent a token or app being connected acts as (THR-201): one of the person's agents in
 * the workspace, or a new one, named like the token unless another name is typed.
 */
export function AgentPicker({
  agents,
  tokenName,
  value,
  onChange,
  disabled,
  fieldClassName,
  labelClassName,
}: {
  /** The person's agents in the chosen workspace. */
  agents: readonly AgentOption[];
  tokenName: string;
  value: AgentPick;
  onChange: (pick: AgentPick) => void;
  disabled?: boolean;
  fieldClassName?: string;
  labelClassName?: string;
}) {
  const selectId = useId();
  const nameId = useId();
  const hintId = useId();
  const creating = value.choice === NEW_AGENT;
  const named = value.name.trim() || tokenName.trim();
  const existing = creating ? agents.find(({ name }) => name === named) : undefined;
  const chosen = agents.find(({ id }) => id === value.choice);
  const hint = creating
    ? existing
      ? `Joins your agent “${existing.name}”.`
      : named
        ? `Comments and mentions will name it “${named}”.`
        : 'Named like the token unless you name it here.'
    : chosen?.paused
      ? `“${chosen.name}” is paused. Its clients are refused until you resume it in Settings → Agents.`
      : (chosen?.subtitle ?? 'Comments and mentions will name this agent.');
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={selectId} className={cn('font-medium text-sm', labelClassName)}>
        Agent
      </label>
      <select
        id={selectId}
        value={value.choice}
        onChange={(event) => onChange({ ...value, choice: event.target.value })}
        aria-describedby={hintId}
        disabled={disabled}
        className={cn(
          'min-h-11 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring',
          fieldClassName,
        )}
      >
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {agent.name}
            {agent.paused ? ' (paused)' : ''}
          </option>
        ))}
        <option value={NEW_AGENT}>New agent…</option>
      </select>
      {creating && (
        <Input
          id={nameId}
          aria-label="New agent’s name"
          value={value.name}
          onChange={(event) => onChange({ ...value, name: event.target.value })}
          placeholder={tokenName.trim() || 'For example, Reviewer'}
          autoComplete="off"
          maxLength={80}
          disabled={disabled}
          className={fieldClassName}
        />
      )}
      <p id={hintId} className="break-words text-muted-foreground text-xs">
        {hint}
      </p>
    </div>
  );
}

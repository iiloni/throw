import type { AgentChoice, AgentGrant, AgentOption, AgentScope } from '@throw/shared';
import { ChevronDown, ShieldAlert, Users } from 'lucide-react';
import { motion, useReducedMotion } from 'motion/react';
import { Fragment, useId } from 'react';
import { AgentAvatar } from '@/components/AgentAvatar/AgentAvatar';
import { AnimatedHeight } from '@/components/AnimatedHeight/AnimatedHeight';
import { SegmentedChoice } from '@/components/SegmentedChoice/SegmentedChoice';
import { curves } from '@/lib/motion';
import { cn } from '@/lib/utils';
import { type AgentPick, AgentPicker, agentChoiceOf, initialAgentPick } from './AgentPicker';

/** What the scope picker holds; each scope keeps its own choices while another is shown. */
export type GrantPick = {
  scope: AgentScope;
  /** A pinned token's agent. */
  pinned: AgentPick;
  /** The agents a `selected` token may act as, by id. */
  allowed: readonly string[];
  /** A shared token's default agent, by id, or null when every call names its agent. */
  defaultId: string | null;
};

export const initialGrantPick = (): GrantPick => ({
  scope: 'pinned',
  pinned: initialAgentPick(),
  allowed: [],
  defaultId: null,
});

/** The picker as it opens for a token or app that already acts as `grant`. */
export function grantPickOf(grant: AgentGrant): GrantPick {
  const pinned = grant.agentScope === 'pinned';
  return {
    scope: grant.agentScope,
    pinned: pinned && grant.agentId ? { choice: grant.agentId, name: '' } : initialAgentPick(),
    allowed: grant.allowedAgentIds,
    defaultId: pinned ? null : grant.agentId,
  };
}

export type GrantFields =
  | { agentScope?: 'pinned'; agent: AgentChoice }
  | { agentScope: 'selected'; allowedAgentIds: string[]; agent: { id: string } | null }
  | { agentScope: 'all'; agent: { id: string } | null };

/**
 * What a pick sends, as creation, approval and `PATCH` take it (THR-237). Without `multi` (a
 * server without the `multiAgentTokens` capability) only a pinned agent, as `agent` alone.
 */
export function grantFieldsOf(pick: GrantPick, tokenName: string, multi: boolean): GrantFields {
  if (!multi || pick.scope === 'pinned') {
    const agent = agentChoiceOf(pick.pinned, tokenName);
    return multi ? { agentScope: 'pinned', agent } : { agent };
  }
  const agent = pick.defaultId ? { id: pick.defaultId } : null;
  return pick.scope === 'selected'
    ? { agentScope: 'selected', allowedAgentIds: [...pick.allowed], agent }
    : { agentScope: 'all', agent };
}

/** Whether the pick can be sent: a selected token needs at least one agent. */
export const grantPickReady = (pick: GrantPick) =>
  pick.scope !== 'selected' || pick.allowed.length > 0;

const SCOPES = [
  { value: 'pinned', label: 'One agent' },
  { value: 'selected', label: 'Selected' },
  { value: 'all', label: 'All agents' },
] as const satisfies ReadonlyArray<{ value: AgentScope; label: string }>;

const SCOPE_HINTS: Record<AgentScope, string> = {
  pinned: 'Acts as one agent only, with that agent’s access and projects.',
  selected: 'Acts as any agent you choose here. Each call names one with asAgent.',
  all: 'Acts as any of your agents in this workspace, including ones you add later. Each call names one with asAgent.',
};

/**
 * Which agents a token or app being connected acts as (THR-237): one (`AgentPicker`), some
 * of the person's agents in the workspace, or all of them, with an optional default for calls
 * that name none. `multi` is the server's `multiAgentTokens` capability; without it, or with
 * no agents to share it among yet, it is the plain agent picker.
 */
export function AgentScopePicker({
  agents,
  tokenName,
  value,
  onChange,
  multi,
  disabled,
  fieldClassName,
  labelClassName,
}: {
  /** The person's agents in the chosen workspace. */
  agents: readonly AgentOption[];
  tokenName: string;
  value: GrantPick;
  onChange: (pick: GrantPick) => void;
  multi: boolean;
  disabled?: boolean;
  fieldClassName?: string;
  labelClassName?: string;
}) {
  const reducedMotion = useReducedMotion();
  const defaultId = useId();
  const defaultHintId = useId();
  const sharing = multi && agents.length > 0;
  const scope = sharing ? value.scope : 'pinned';
  const pinned = (
    <AgentPicker
      agents={agents}
      tokenName={tokenName}
      value={value.pinned}
      onChange={(pick) => onChange({ ...value, scope: 'pinned', pinned: pick })}
      disabled={disabled}
      fieldClassName={fieldClassName}
      labelClassName={labelClassName}
    />
  );
  if (!sharing) return pinned;
  const eligible =
    scope === 'selected' ? agents.filter(({ id }) => value.allowed.includes(id)) : agents;
  const toggle = (id: string) => {
    const allowed = value.allowed.includes(id)
      ? value.allowed.filter((other) => other !== id)
      : [...value.allowed, id];
    // A default the token can no longer act as is dropped with it.
    onChange({
      ...value,
      allowed,
      defaultId: value.defaultId && allowed.includes(value.defaultId) ? value.defaultId : null,
    });
  };
  const fallback = eligible.find(({ id }) => id === value.defaultId);

  return (
    <div className="flex flex-col gap-3">
      <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-2">
        <legend className={cn('mb-2 font-medium text-sm', labelClassName)}>Acts as</legend>
        <div className="rounded-2xl bg-foreground/[0.05]">
          <SegmentedChoice
            legend="Which agents it acts as"
            options={SCOPES}
            value={scope}
            onChange={(next) =>
              onChange({
                ...value,
                scope: next,
                // An `all` default may be any agent; a `selected` one must be among its agents.
                defaultId:
                  next === 'selected' && value.defaultId && !value.allowed.includes(value.defaultId)
                    ? null
                    : value.defaultId,
              })
            }
          />
        </div>
      </fieldset>

      {/* The fields change with the scope: the surface springs to their height (its margin
          keeps their focus rings clear of its clip) while the new ones fade in. */}
      <div className="-m-1">
        <AnimatedHeight anchor="top">
          <motion.div
            key={scope}
            initial={reducedMotion ? false : { opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={curves.enter}
            className="flex flex-col gap-3 p-1"
          >
            <p className="-mt-1 break-words text-muted-foreground text-xs">{SCOPE_HINTS[scope]}</p>
            {scope === 'pinned' ? (
              pinned
            ) : (
              <>
                {scope === 'selected' && (
                  <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-1">
                    <legend className={cn('mb-1 font-medium text-sm', labelClassName)}>
                      Its agents
                    </legend>
                    {agents.map((agent) => (
                      <label
                        key={agent.id}
                        className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-2 hover:bg-foreground/[0.04] has-[:disabled]:cursor-default"
                      >
                        <AgentAvatar agent={agent} className="size-8 [&_svg]:size-4" />
                        <span className="min-w-0 flex-1 break-words text-sm">
                          <span className="font-medium">{agent.name}</span>
                          {agent.paused && <span className="text-muted-foreground"> (paused)</span>}
                          {agent.subtitle && (
                            <span className="block text-muted-foreground text-xs">
                              {agent.subtitle}
                            </span>
                          )}
                        </span>
                        <input
                          type="checkbox"
                          checked={value.allowed.includes(agent.id)}
                          onChange={() => toggle(agent.id)}
                          className="size-4 shrink-0 accent-brand"
                        />
                      </label>
                    ))}
                  </fieldset>
                )}
                <div className="flex flex-col gap-2">
                  <label htmlFor={defaultId} className={cn('font-medium text-sm', labelClassName)}>
                    Default agent
                  </label>
                  <select
                    id={defaultId}
                    value={fallback?.id ?? ''}
                    onChange={(event) =>
                      onChange({ ...value, defaultId: event.target.value || null })
                    }
                    aria-describedby={defaultHintId}
                    disabled={disabled}
                    className={cn(
                      'min-h-11 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring',
                      fieldClassName,
                    )}
                  >
                    <option value="">None — require asAgent</option>
                    {eligible.map((agent) => (
                      <option key={agent.id} value={agent.id}>
                        {agent.name}
                        {agent.paused ? ' (paused)' : ''}
                      </option>
                    ))}
                  </select>
                  <p id={defaultHintId} className="break-words text-muted-foreground text-xs">
                    {fallback
                      ? `A call that names no agent acts as “${fallback.name}”.`
                      : 'Every call must name its agent with asAgent.'}
                  </p>
                </div>
                <SharedCredentialNotice />
              </>
            )}
          </motion.div>
        </AnimatedHeight>
      </div>
    </div>
  );
}

/** Why sharing a credential among agents trades isolation for convenience. */
function SharedCredentialNotice() {
  return (
    <p className="flex items-start gap-2 rounded-2xl bg-foreground/[0.05] px-3 py-2.5 text-muted-foreground text-xs">
      <ShieldAlert aria-hidden className="mt-px size-4 shrink-0 text-foreground" />
      <span className="min-w-0 break-words">
        Each call keeps the access tier and projects of the agent it names, but whoever holds this
        credential can choose any of its agents. For strict isolation, give each agent its own
        token.
      </span>
    </p>
  );
}

/** The parts of `grantSummary`, which a narrow row breaks between and never inside. */
function grantSummaryParts(grant: AgentGrant, agents: readonly AgentOption[]) {
  const named = agents.find(({ id }) => id === grant.agentId)?.name;
  if (grant.agentScope === 'pinned') return [named ?? 'An agent'];
  const count = grant.allowedAgentIds.length;
  const who =
    grant.agentScope === 'all' ? 'All agents' : `${count} ${count === 1 ? 'agent' : 'agents'}`;
  return [who, named ? `Default: ${named}` : 'asAgent required'];
}

/** One line for which agents a token or app acts as, such as `3 agents · Default: Reviewer`. */
export const grantSummary = (grant: AgentGrant, agents: readonly AgentOption[]) =>
  grantSummaryParts(grant, agents).join(' · ');

/**
 * The badge on a token's or app's row: its agent's mark and name when it is pinned to one, or
 * a shared one's agents and default. With `onChange` it is the button that changes them.
 */
export function AgentGrantBadge({
  grant,
  agents,
  onChange,
  changeLabel,
}: {
  grant: AgentGrant;
  agents: readonly AgentOption[];
  onChange?: () => void;
  /** What the button does, read before the summary: `Change agents for T3 Code laptop`. */
  changeLabel?: string;
}) {
  const agent =
    grant.agentScope === 'pinned' ? agents.find(({ id }) => id === grant.agentId) : undefined;
  const parts = grantSummaryParts(grant, agents);
  const className = cn(
    'inline-flex min-w-0 max-w-full items-center gap-1 rounded-[0.625rem] py-px pr-2 pl-0.5 text-left font-medium text-xs leading-5',
    agent?.color ? 'bg-tint text-tint-accent' : 'bg-foreground/[0.06] text-foreground',
    onChange &&
      'relative outline-none ring-inset after:absolute after:-inset-y-2.5 after:inset-x-0 hover:ring-1 hover:ring-foreground/15 focus-visible:ring-2 focus-visible:ring-ring/60',
  );
  const content = (
    <>
      {grant.agentScope === 'pinned' ? (
        <AgentAvatar agent={agent} className="size-4 bg-transparent [&_svg]:size-3" />
      ) : (
        <Users aria-hidden className="ml-1 size-3 shrink-0" />
      )}
      <span className="min-w-0 whitespace-normal break-words">
        {parts.map((part, index) => (
          <Fragment key={part}>
            {index > 0 && ' '}
            <span className="inline-block max-w-full">
              {part}
              {index < parts.length - 1 && ' ·'}
            </span>
          </Fragment>
        ))}
      </span>
      {onChange && <ChevronDown aria-hidden className="-mr-0.5 size-3 shrink-0 opacity-70" />}
    </>
  );
  return onChange ? (
    <button
      type="button"
      data-color={agent?.color ?? undefined}
      className={className}
      onClick={onChange}
    >
      {changeLabel && <span className="sr-only">{changeLabel}: </span>}
      {content}
    </button>
  ) : (
    <span data-color={agent?.color ?? undefined} className={className}>
      {content}
    </span>
  );
}

/** The grant a token or app has once `fields` are saved, until the server's list says so. */
export function grantOfFields(tokenId: string, fields: GrantFields): AgentGrant {
  const scope = fields.agentScope ?? 'pinned';
  return {
    tokenId,
    agentScope: scope,
    agentId: fields.agent && 'id' in fields.agent ? fields.agent.id : null,
    allowedAgentIds: fields.agentScope === 'selected' ? fields.allowedAgentIds : [],
  };
}

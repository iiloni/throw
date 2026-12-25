import {
  AGENT_ACCESS_LABELS,
  type Agent,
  type AgentAccess,
  type AgentConnection,
  agentNameSchema,
  agentSubtitleSchema,
  type Color,
  colorSchema,
  MAX_AGENT_SUBTITLE_LENGTH,
  type Project,
  type UpdateAgent,
  updateAgentSchema,
  type Workspace,
} from '@throw/shared';
import {
  AppWindow,
  Check,
  KeyRound,
  Layers,
  ListChecks,
  type LucideIcon,
  MessageSquare,
  Plus,
  ShieldCheck,
  SquarePen,
  Users,
} from 'lucide-react';
import { type FormEvent, useContext, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AgentAvatar, isAgentIcon } from '@/components/AgentAvatar/AgentAvatar';
import {
  AgentChanges,
  type SettingWords,
  undoFields,
} from '@/components/AgentChanges/AgentChanges';
import { ColorPicker, colorName } from '@/components/ColorPicker/ColorPicker';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import {
  PROJECT_ICON_LABELS,
  ProjectIcon,
  type ProjectIconName,
} from '@/components/ProjectIcon/ProjectIcon';
import { ProjectIconPicker } from '@/components/ProjectIconPicker/ProjectIconPicker';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { AgentWebhooks } from '@/components/Webhooks/AgentWebhooks';
import { InstructionsField } from '@/components/WorkflowInstructions/WorkflowInstructions';
import { ApiError, api } from '@/lib/api';
import {
  CompatibilityError,
  ensureAgentAccessSupport,
  useAgentAccessSupport,
  useMcpInstructionWritesSupport,
  useMcpSettingWritesSupport,
} from '@/lib/compatibility';
import { McpSettingsContext } from '@/lib/mcpSettings';
import { refreshMentionables } from '@/lib/mentionables';
import { WebhookSettingsContext } from '@/lib/webhookSettings';

type State = { status: 'loading' | 'unavailable' | 'error' } | { status: 'ready'; agents: Agent[] };

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const byName = (a: Agent, b: Agent) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
const selectClass =
  'min-h-11 w-full rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring';

/** Changes to agents change how mentions, comments and history read on this device. */
const refreshLooks = (workspaceId: string) => void refreshMentionables(workspaceId, true);

/**
 * Settings → Agents for one workspace (THR-201): the roles the person's MCP clients act as,
 * apart from the tokens and apps they connect with. Each agent has a name, a role line, a
 * color and icon, role instructions its clients read on connecting, an access tier and the
 * projects it reaches (THR-215), and can be paused, have its connections moved, be merged into
 * another, or (with nothing connected) be deleted. `projects` are the workspace's active ones.
 */
export function AgentSettings({
  workspace,
  projects,
}: {
  workspace: Workspace;
  projects: readonly Project[];
}) {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (state.status !== 'loading') return;
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), 10_000);
    let left = false;
    void api
      .agents(workspace.id, abort.signal)
      .then(
        ({ agents }) => {
          if (!left) setState({ status: 'ready', agents });
        },
        (error: unknown) => {
          if (left) return;
          // An older server has no route, or no compatibility check to reach it through.
          const missing =
            (error instanceof ApiError && error.status === 404) ||
            (error instanceof CompatibilityError && error.issue === 'server-too-old');
          setState({ status: missing ? 'unavailable' : 'error' });
        },
      )
      .finally(() => window.clearTimeout(timeout));
    return () => {
      left = true;
      window.clearTimeout(timeout);
      abort.abort();
    };
  }, [state.status, workspace.id]);

  const mcp = useContext(McpSettingsContext);
  const webhooks = useContext(WebhookSettingsContext);
  const refreshWebhooks = webhooks?.refresh;
  // Each card lists the webhooks linked to its agent, which may have changed on their own page.
  useEffect(() => refreshWebhooks?.(), [refreshWebhooks]);
  // Saves can land in any order, so each applies to the list as it is by then.
  const edit = (change: (agents: Agent[]) => Agent[]) => {
    setState((latest) =>
      latest.status === 'ready'
        ? { status: 'ready', agents: change(latest.agents).sort(byName) }
        : latest,
    );
    refreshLooks(workspace.id);
    // Tokens and connected apps name the agent each acts as.
    mcp?.refresh();
    // Linked webhooks follow its pause and projects, and a merge or deletion moves or ends them.
    refreshWebhooks?.();
  };
  const without = (agents: Agent[], ...ids: string[]) =>
    agents.filter(({ id }) => !ids.includes(id));
  const put = (agent: Agent) => edit((agents) => [...without(agents, agent.id), agent]);

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Agents"
        description="An agent is a role your MCP clients act as in this workspace, such as Reviewer. A token or app names the machine it runs on; comments, mentions and history name its agent."
      >
        {state.status === 'ready' ? (
          <>
            {state.agents.length === 0 && (
              <SettingsRow
                label="No agents yet"
                description="Create one here, or when you create a token or approve an app."
              />
            )}
            <div className="px-4 py-2">
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-0"
                onClick={() => setCreating(true)}
              >
                <Plus aria-hidden /> New agent
              </Button>
            </div>
          </>
        ) : state.status === 'loading' ? (
          <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
            Loading agents…
          </p>
        ) : state.status === 'unavailable' ? (
          <SettingsRow label="Agents require a newer Throw server" />
        ) : (
          <SettingsRow
            label="Could not load agents"
            description="Check your connection and try again."
          >
            <Button
              type="button"
              variant="secondary"
              onClick={() => setState({ status: 'loading' })}
            >
              Retry
            </Button>
          </SettingsRow>
        )}
      </SettingsSection>

      {state.status === 'ready' &&
        state.agents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            projects={projects}
            others={state.agents.filter(({ id }) => id !== agent.id)}
            onChanged={put}
            onReplaced={(agents) => edit(() => agents)}
            onMerged={(merged) =>
              edit((agents) => [...without(agents, agent.id, merged.id), merged])
            }
            onRemoved={() => edit((agents) => without(agents, agent.id))}
          />
        ))}

      {creating && (
        <AgentForm
          workspaceId={workspace.id}
          onSaved={(agent) => {
            put(agent);
            setCreating(false);
          }}
          onClose={() => setCreating(false)}
        />
      )}
    </div>
  );
}

type SharedConnection = Agent['sharedConnections'][number];

function connectionLine(connection: AgentConnection | SharedConnection) {
  const kind = connection.kind === 'app' ? (connection.clientName ?? 'App') : 'Token';
  const used = connection.lastUsedAt
    ? `Last used ${when.format(new Date(connection.lastUsedAt))}`
    : 'Not used yet';
  if (!('agentScope' in connection)) return `${kind} · ${used}`;
  // A shared one (THR-237) says whom it is shared among, and whether calls default to this one.
  const among = connection.agentScope === 'all' ? 'All agents' : 'Selected agents';
  return [kind, among, connection.isDefault && 'Default', used].filter(Boolean).join(' · ');
}

/**
 * What deleting an agent does to the tokens and apps shared with it (THR-237): they stay, and
 * those that defaulted to it must name an agent on every call.
 */
export function sharedDeleteNotice(agent: Pick<Agent, 'name' | 'sharedConnections'>) {
  const shared = agent.sharedConnections;
  if (shared.length === 0) return null;
  const defaults = shared.filter(({ isDefault }) => isDefault).length;
  if (shared.length === 1) {
    const only = shared[0]!;
    const stays = `“${only.name}” is shared with other agents. It stays connected, but can no longer act as ${agent.name}.`;
    return defaults
      ? `${stays} Its calls will have to name their agent, since this was its default.`
      : stays;
  }
  const stay = `${shared.length} shared tokens and apps stay connected, but can no longer act as ${agent.name}.`;
  return defaults
    ? `${stay} ${defaults === 1 ? 'The one' : `The ${defaults}`} that defaulted to it will have to name an agent on every call.`
    : stay;
}

const CHANGE_WORDS: SettingWords = {
  name: { label: 'Name', say: String },
  subtitle: { label: 'Role', say: (value) => (value ? String(value) : 'None') },
  color: {
    label: 'Color',
    say: (value) => {
      const color = colorSchema.safeParse(value);
      return color.success ? colorName(color.data) : 'None';
    },
  },
  icon: {
    label: 'Icon',
    say: (value) => {
      if (typeof value !== 'string') return 'None';
      return isAgentIcon(value) ? PROJECT_ICON_LABELS[value as ProjectIconName] : value;
    },
  },
};

const TIERS: { value: AgentAccess; icon: LucideIcon; description: string }[] = [
  {
    value: 'read_comment',
    icon: MessageSquare,
    description: 'Reads its projects, comments and reacts. Changes nothing else.',
  },
  {
    value: 'contributor',
    icon: SquarePen,
    description: 'Also creates, edits, moves, tags, relates and releases tasks.',
  },
  {
    value: 'full',
    icon: ShieldCheck,
    description: 'Also manages projects, statuses and tags.',
  },
];

/** One line for an agent's access: its tier and how many projects it reaches. */
export function accessSummary(agent: Agent, projects: readonly Project[]) {
  const tier = AGENT_ACCESS_LABELS[agent.access];
  if (agent.projectIds === null) return `${tier} · All projects`;
  // Trashed projects stay on the list for when they are restored, but are not counted.
  const reached = projects.filter(({ id }) => agent.projectIds?.includes(id));
  if (reached.length === 0) return `${tier} · No projects`;
  if (reached.length === 1) return `${tier} · ${reached[0]!.name}`;
  return `${tier} · ${reached.length} projects`;
}

function AgentCard({
  agent,
  projects,
  others,
  onChanged,
  onReplaced,
  onMerged,
  onRemoved,
}: {
  agent: Agent;
  projects: readonly Project[];
  others: Agent[];
  onChanged: (agent: Agent) => void;
  onReplaced: (agents: Agent[]) => void;
  onMerged: (into: Agent) => void;
  onRemoved: () => void;
}) {
  const accessSupported = useAgentAccessSupport();
  const [editing, setEditing] = useState(false);
  const [scoping, setScoping] = useState(false);
  const [moving, setMoving] = useState<AgentConnection | null>(null);
  const [merging, setMerging] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pausing, setPausing] = useState(false);

  async function update(changes: UpdateAgent, failure: string) {
    try {
      onChanged(await api.updateAgent(agent.id, changes));
      return true;
    } catch {
      toast.error(failure);
      return false;
    }
  }

  return (
    <>
      <SettingsSection
        title={agent.name}
        icon={<AgentAvatar agent={agent} className="size-5 [&_svg]:size-3" />}
        description={agent.subtitle ?? undefined}
        action={
          <Button
            type="button"
            variant="ghost"
            className="-my-2 min-h-9 px-2"
            aria-label={`Edit ${agent.name}`}
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        }
      >
        {agent.agentChanges.length > 0 && (
          <div className="flex px-4 py-1">
            <AgentChanges
              changes={agent.agentChanges}
              words={CHANGE_WORDS}
              undo={(change) => {
                const body = updateAgentSchema.safeParse(undoFields(change, agent));
                return body.success
                  ? async () => onChanged(await api.updateAgent(agent.id, body.data))
                  : null;
              }}
            />
          </div>
        )}
        <SettingsRow
          label="Paused"
          description={
            agent.paused
              ? 'Its clients are refused until you resume it.'
              : 'Stops its clients without revoking their tokens.'
          }
        >
          <Switch
            checked={agent.paused}
            disabled={pausing}
            aria-label={`Pause ${agent.name}`}
            onCheckedChange={async (paused) => {
              setPausing(true);
              await update(
                { paused },
                paused ? 'Could not pause the agent.' : 'Could not resume the agent.',
              );
              setPausing(false);
            }}
          />
        </SettingsRow>
        {accessSupported && (
          <SettingsRow label="Access" description={accessSummary(agent, projects)}>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 shrink-0"
              aria-label={`Change access for ${agent.name}`}
              onClick={() => setScoping(true)}
            >
              Change
            </Button>
          </SettingsRow>
        )}
        {agent.connections.length === 0 && agent.sharedConnections.length === 0 ? (
          <SettingsRow
            label="Nothing connected"
            description="Choose this agent when you create a token or approve an app."
          />
        ) : (
          agent.connections.map((connection) => (
            <SettingsRow
              key={connection.id}
              icon={connection.kind === 'app' ? AppWindow : KeyRound}
              label={<span className="break-all">{connection.name}</span>}
              description={connectionLine(connection)}
            >
              {others.length > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  aria-label={`Move ${connection.name} to another agent`}
                  onClick={() => setMoving(connection)}
                >
                  Move
                </Button>
              )}
            </SettingsRow>
          ))
        )}
        {agent.sharedConnections.map((connection) => (
          <SettingsRow
            key={connection.id}
            icon={connection.kind === 'app' ? AppWindow : KeyRound}
            label={
              <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="break-all">{connection.name}</span>
                <span className="inline-flex items-center gap-1 rounded-full bg-foreground/[0.06] px-2 py-px font-medium text-muted-foreground text-xs leading-5">
                  <Users aria-hidden className="size-3" />
                  Shared
                </span>
              </span>
            }
            description={connectionLine(connection)}
          />
        ))}
        <AgentWebhooks agent={agent} />
        <InstructionsField
          key={agent.instructions ?? ''}
          value={agent.instructions}
          label="Role instructions"
          placeholder="What this agent does here, and how. Its clients read these after the workspace’s."
          onSave={(instructions) =>
            update({ instructions }, 'Could not save the role instructions.')
          }
        />
        {(others.length > 0 || agent.connections.length === 0) && (
          <div className="flex flex-wrap gap-2 px-4 py-2">
            {others.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-0"
                onClick={() => setMerging(true)}
              >
                Merge into another agent
              </Button>
            )}
            {agent.connections.length === 0 && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 px-0 text-destructive hover:text-destructive"
                onClick={() => setDeleting(true)}
              >
                Delete agent
              </Button>
            )}
          </div>
        )}
      </SettingsSection>

      {editing && (
        <AgentForm
          agent={agent}
          workspaceId={agent.workspaceId}
          onSaved={(saved) => {
            onChanged(saved);
            setEditing(false);
          }}
          onClose={() => setEditing(false)}
        />
      )}
      {scoping && (
        <AccessForm
          agent={agent}
          projects={projects}
          onSaved={(saved) => {
            onChanged(saved);
            setScoping(false);
          }}
          onClose={() => setScoping(false)}
        />
      )}
      {moving && (
        <ChooseAgent
          title="Move to another agent"
          explanation={`“${moving.name}” will act as the agent you choose from its next request, with that agent’s access and projects. What it already wrote stays with ${agent.name}.`}
          action="Move"
          busyAction="Moving…"
          others={others}
          onChoose={async (target) => {
            onReplaced((await api.moveAgentConnection(target.id, moving.id)).agents);
          }}
          failure="Could not move the connection. Try again."
          onClose={() => setMoving(null)}
        />
      )}
      {merging && (
        <ChooseAgent
          title={`Merge ${agent.name}`}
          explanation={`Its tokens and apps move to the agent you choose, taking that agent’s access and projects, and its comments, history and mentions will name that agent. Its webhooks wake that agent instead, within that agent’s projects. ${agent.name} is then deleted. This cannot be undone.`}
          action="Merge"
          busyAction="Merging…"
          destructive
          others={others}
          onChoose={async (target) => {
            onMerged(await api.mergeAgent(agent.id, target.id));
          }}
          failure="Could not merge the agents. Try again."
          onClose={() => setMerging(false)}
        />
      )}
      {deleting && (
        <DeleteAgent agent={agent} onDeleted={onRemoved} onClose={() => setDeleting(false)} />
      )}
    </>
  );
}

/** Creates an agent, or edits one's name, role line, color and icon. */
function AgentForm({
  agent,
  workspaceId,
  onSaved,
  onClose,
}: {
  agent?: Agent;
  workspaceId: string;
  onSaved: (agent: Agent) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(agent?.name ?? '');
  const [subtitle, setSubtitle] = useState(agent?.subtitle ?? '');
  const [color, setColor] = useState<Color | null>(agent?.color ?? null);
  const [icon, setIcon] = useState<string | null>(
    isAgentIcon(agent?.icon) ? (agent?.icon ?? null) : null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameId = useId();
  const subtitleId = useId();
  const nameField = useRef<HTMLInputElement>(null);
  const close = () => {
    if (!busy) onClose();
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const parsedName = agentNameSchema.safeParse(name);
    const parsedSubtitle = agentSubtitleSchema.safeParse(subtitle);
    if (!parsedName.success || !parsedSubtitle.success) {
      setError(
        parsedName.success
          ? `Keep the role to ${MAX_AGENT_SUBTITLE_LENGTH} characters on one line.`
          : 'Enter a name of up to 80 characters.',
      );
      return;
    }
    setBusy(true);
    setError('');
    const fields = {
      name: parsedName.data,
      subtitle: parsedSubtitle.data,
      color,
      icon,
    };
    try {
      onSaved(
        agent
          ? await api.updateAgent(agent.id, fields)
          : await api.createAgent({ workspaceId, ...fields }),
      );
    } catch (failure) {
      setError(
        failure instanceof ApiError && failure.status === 409
          ? 'You already have an agent of that name here.'
          : 'Could not save the agent. Check your connection and try again.',
      );
      setBusy(false);
    }
  }

  return (
    <ManagementSurface
      open
      title={agent ? `Edit ${agent.name}` : 'New agent'}
      onClose={close}
      initialFocusRef={nameField}
    >
      <form onSubmit={submit} className="flex flex-col gap-5 px-4 pb-4">
        <div className="flex items-center gap-3">
          <AgentAvatar agent={{ color, icon }} className="size-10 [&_svg]:size-5" />
          <label
            htmlFor={nameId}
            className="flex min-w-0 flex-1 flex-col gap-2 font-medium text-sm"
          >
            Name
            <Input
              id={nameId}
              ref={nameField}
              value={name}
              onChange={(event) => {
                setName(event.target.value);
                setError('');
              }}
              autoComplete="off"
              placeholder="For example, Reviewer"
              maxLength={80}
              required
              disabled={busy}
            />
          </label>
        </div>
        <label htmlFor={subtitleId} className="flex flex-col gap-2 font-medium text-sm">
          Role
          <Input
            id={subtitleId}
            value={subtitle}
            onChange={(event) => {
              setSubtitle(event.target.value);
              setError('');
            }}
            autoComplete="off"
            placeholder="For example, Reviews PRs and specs"
            maxLength={MAX_AGENT_SUBTITLE_LENGTH}
            disabled={busy}
          />
          <span className="font-normal text-muted-foreground text-xs">
            Shown beside its name when you @mention it.
          </span>
        </label>
        <ColorPicker allowNone legend="Agent color" value={color} onChange={setColor} />
        <ProjectIconPicker
          legend="Agent icon"
          value={icon}
          color={color ?? 'gray'}
          onChange={setIcon}
        />
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || !name.trim()}>
            {busy ? 'Saving…' : agent ? 'Save' : 'Create agent'}
          </Button>
        </div>
      </form>
    </ManagementSurface>
  );
}

const optionClass =
  'relative flex min-h-11 cursor-pointer select-none items-start gap-3 rounded-2xl border-2 border-transparent bg-foreground/[0.04] px-3 py-3 transition-colors duration-200 hover:bg-foreground/[0.07] has-[:checked]:border-brand has-[:checked]:bg-foreground/[0.08] has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/60 has-[:disabled]:cursor-default has-[:disabled]:opacity-60';

/** A card that is wholly its radio, as the GitHub connection's access modes are. */
function OptionCard({
  name,
  checked,
  onChange,
  icon: Icon,
  label,
  description,
}: {
  name: string;
  checked: boolean;
  onChange: () => void;
  icon: LucideIcon;
  label: string;
  description: string;
}) {
  return (
    <label className={optionClass}>
      <input
        type="radio"
        name={name}
        checked={checked}
        onChange={onChange}
        className="absolute inset-0 cursor-pointer appearance-none rounded-[inherit] opacity-0"
      />
      <Icon className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-sm">{label}</span>
        <span className="block text-muted-foreground text-sm">{description}</span>
      </span>
      {checked && <Check className="mt-0.5 size-4 shrink-0" aria-hidden />}
    </label>
  );
}

/**
 * Sets what an agent's clients may do over MCP and in which projects (THR-215). Only people
 * change it, here; no MCP tool can.
 */
function AccessForm({
  agent,
  projects,
  onSaved,
  onClose,
}: {
  agent: Agent;
  projects: readonly Project[];
  onSaved: (agent: Agent) => void;
  onClose: () => void;
}) {
  const instructionWrites = useMcpInstructionWritesSupport();
  const settingWrites = useMcpSettingWritesSupport();
  const [access, setAccess] = useState<AgentAccess>(agent.access);
  const [scoped, setScoped] = useState(agent.projectIds !== null);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(agent.projectIds ?? []));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const tierName = useId();
  const scopeName = useId();
  const close = () => {
    if (!busy) onClose();
  };
  const toggle = (id: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      // Asked afresh: a remembered answer, or a form opened before the server changed, could
      // send fields an older server refuses.
      await ensureAgentAccessSupport(true);
      // Projects in the trash stay chosen (they are not listed), for when they are restored.
      onSaved(await api.updateAgent(agent.id, { access, projectIds: scoped ? [...chosen] : null }));
    } catch (failure) {
      setError(
        failure instanceof CompatibilityError && failure.issue === 'server-too-old'
          ? 'Access needs a newer Throw server.'
          : 'Could not save its access. Check your connection and try again.',
      );
      setBusy(false);
    }
  }

  return (
    <ManagementSurface open title={`Access for ${agent.name}`} onClose={close}>
      <form onSubmit={save} className="flex flex-col gap-5 px-4 pb-4">
        <fieldset className="flex flex-col gap-2" disabled={busy}>
          <legend className="mb-2 font-medium text-sm">What it can do</legend>
          {TIERS.map((tier) => (
            <OptionCard
              key={tier.value}
              name={tierName}
              checked={access === tier.value}
              onChange={() => setAccess(tier.value)}
              icon={tier.icon}
              label={AGENT_ACCESS_LABELS[tier.value]}
              description={
                tier.value !== 'full' || !instructionWrites
                  ? tier.description
                  : settingWrites
                    ? 'Also manages projects, statuses and tags, and edits workflow and role instructions, what webhooks send, and agents’ names and looks.'
                    : 'Also manages projects, statuses and tags, and edits workflow and role instructions.'
              }
            />
          ))}
        </fieldset>
        <fieldset className="flex flex-col gap-2" disabled={busy}>
          <legend className="mb-2 font-medium text-sm">Projects</legend>
          <OptionCard
            name={scopeName}
            checked={!scoped}
            onChange={() => setScoped(false)}
            icon={Layers}
            label="All projects"
            description="Every project in this workspace, including new ones."
          />
          <OptionCard
            name={scopeName}
            checked={scoped}
            onChange={() => setScoped(true)}
            icon={ListChecks}
            label="Selected projects"
            description={
              instructionWrites
                ? `Only the ones you choose. It cannot create or reorder projects, edit workspace instructions or change another agent’s instructions${settingWrites ? ', name or look, and sees only webhooks that stay within them' : ''}.`
                : 'Only the ones you choose. It cannot create or reorder projects.'
            }
          />
          {scoped && (
            <fieldset className="flex min-w-0 flex-col gap-1 pt-1" aria-label="Its projects">
              {projects.length === 0 && (
                <p className="px-1 text-muted-foreground text-sm">
                  This workspace has no projects yet.
                </p>
              )}
              {projects.map((project) => (
                <label
                  key={project.id}
                  className="flex min-h-11 cursor-pointer items-center gap-3 rounded-xl px-2 hover:bg-foreground/[0.04]"
                >
                  <span
                    data-color={project.color}
                    className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-tint text-tint-accent"
                  >
                    <ProjectIcon name={project.icon} className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1 break-words text-sm">
                    <span className="font-medium">{project.name}</span>{' '}
                    <span className="text-muted-foreground">{project.key}</span>
                  </span>
                  <input
                    type="checkbox"
                    checked={chosen.has(project.id)}
                    onChange={() => toggle(project.id)}
                    className="size-4 shrink-0 accent-brand"
                  />
                </label>
              ))}
            </fieldset>
          )}
        </fieldset>
        <p className="text-muted-foreground text-sm">
          It applies from its clients’ next request. They are told it when they connect, and can
          never change it.
        </p>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </ManagementSurface>
  );
}

/** Picks one of the workspace's other agents to move a connection to, or merge into. */
function ChooseAgent({
  title,
  explanation,
  action,
  busyAction,
  destructive = false,
  others,
  onChoose,
  failure,
  onClose,
}: {
  title: string;
  explanation: string;
  action: string;
  busyAction: string;
  destructive?: boolean;
  others: Agent[];
  onChoose: (target: Agent) => Promise<void>;
  failure: string;
  onClose: () => void;
}) {
  const [targetId, setTargetId] = useState(others[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (!busy) onClose();
  };
  async function choose() {
    const target = others.find(({ id }) => id === targetId);
    if (busy || !target) return;
    setBusy(true);
    setError('');
    try {
      await onChoose(target);
      onClose();
    } catch {
      setError(failure);
      setBusy(false);
    }
  }
  return (
    <ManagementSurface open title={title} onClose={close} fit>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <label className="flex flex-col gap-2 font-medium text-sm">
          Agent
          <select
            value={targetId}
            onChange={(event) => setTargetId(event.target.value)}
            className={selectClass}
            disabled={busy}
          >
            {others.map((other) => (
              <option key={other.id} value={other.id}>
                {other.name}
                {other.paused ? ' (paused)' : ''}
              </option>
            ))}
          </select>
        </label>
        <p className="break-words text-muted-foreground text-sm">{explanation}</p>
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button
            type="button"
            variant={destructive ? 'destructive' : 'default'}
            disabled={busy || !targetId}
            onClick={() => void choose()}
          >
            {busy ? busyAction : action}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

function DeleteAgent({
  agent,
  onDeleted,
  onClose,
}: {
  agent: Agent;
  onDeleted: () => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (!busy) onClose();
  };
  const notice = sharedDeleteNotice(agent);
  async function remove() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.deleteAgent(agent.id);
      onDeleted();
      onClose();
    } catch (failure) {
      setError(
        failure instanceof ApiError && failure.status === 409
          ? 'Something connected to it since. Move or revoke that first.'
          : 'Could not delete the agent. Try again.',
      );
      setBusy(false);
    }
  }
  return (
    <ManagementSurface open title={`Delete ${agent.name}`} onClose={close} fit>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <p className="break-words text-muted-foreground text-sm">
          Comments that mention it keep the name they were written with, and what it wrote names the
          token it came through. Its webhooks are deleted with it. To keep its comments, history and
          webhooks under another agent, merge it instead.
        </p>
        {notice && <p className="break-words text-muted-foreground text-sm">{notice}</p>}
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? 'Deleting…' : 'Delete agent'}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

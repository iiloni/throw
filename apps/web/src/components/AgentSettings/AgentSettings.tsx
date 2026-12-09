import {
  type Agent,
  type AgentConnection,
  agentNameSchema,
  agentSubtitleSchema,
  type Color,
  MAX_AGENT_SUBTITLE_LENGTH,
  type UpdateAgent,
  type Workspace,
} from '@throw/shared';
import { AppWindow, KeyRound, Plus } from 'lucide-react';
import { type FormEvent, useContext, useEffect, useId, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AgentAvatar, isAgentIcon } from '@/components/AgentAvatar/AgentAvatar';
import { ColorPicker } from '@/components/ColorPicker/ColorPicker';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { ProjectIconPicker } from '@/components/ProjectIconPicker/ProjectIconPicker';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { InstructionsField } from '@/components/WorkflowInstructions/WorkflowInstructions';
import { ApiError, api } from '@/lib/api';
import { CompatibilityError } from '@/lib/compatibility';
import { McpSettingsContext } from '@/lib/mcpSettings';
import { refreshMentionables } from '@/lib/mentionables';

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
 * color and icon, role instructions its clients read on connecting, and can be paused, have
 * its connections moved, be merged into another, or (with nothing connected) be deleted.
 */
export function AgentSettings({ workspace }: { workspace: Workspace }) {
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

function connectionLine(connection: AgentConnection) {
  const kind = connection.kind === 'app' ? (connection.clientName ?? 'App') : 'Token';
  const used = connection.lastUsedAt
    ? `Last used ${when.format(new Date(connection.lastUsedAt))}`
    : 'Not used yet';
  return `${kind} · ${used}`;
}

function AgentCard({
  agent,
  others,
  onChanged,
  onReplaced,
  onMerged,
  onRemoved,
}: {
  agent: Agent;
  others: Agent[];
  onChanged: (agent: Agent) => void;
  onReplaced: (agents: Agent[]) => void;
  onMerged: (into: Agent) => void;
  onRemoved: () => void;
}) {
  const [editing, setEditing] = useState(false);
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
        {agent.connections.length === 0 ? (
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
      {moving && (
        <ChooseAgent
          title="Move to another agent"
          explanation={`“${moving.name}” will act as the agent you choose from its next request. What it already wrote stays with ${agent.name}.`}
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
          explanation={`Its tokens and apps move to the agent you choose, and its comments, history and mentions will name that agent. ${agent.name} is then deleted. This cannot be undone.`}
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
          token it came through. To keep its comments and history under another agent, merge it
          instead.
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
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? 'Deleting…' : 'Delete agent'}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

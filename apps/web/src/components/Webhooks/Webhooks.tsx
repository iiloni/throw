import {
  createWebhookSchema,
  type UpdateWebhook,
  updateWebhookSchema,
  WEBHOOK_QUIET_WINDOW_PRESETS,
  type Webhook,
  type WebhookAgentTrigger,
  type WebhooksResponse,
  webhookUrlSchema,
} from '@throw/shared';
import { Copy, Plus, Webhook as WebhookIcon } from 'lucide-react';
import {
  type ContextType,
  type FormEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { WebhookSettingsContext, webhookErrorMessage } from '@/lib/webhookSettings';
import { WebhookChanges } from './WebhookChanges';
import {
  changedFilters,
  type FilterValue,
  filterIssue,
  filterSummary,
  filtersOf,
  noFilters,
  quietWindowLabel,
  WebhookFilters,
} from './WebhookFilters';

type Workspaces = WebhooksResponse['workspaces'];
type WebhookAgent = Workspaces[number]['agents'][number];
type Settings = NonNullable<ContextType<typeof WebhookSettingsContext>>;

const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const selectClass =
  'min-h-11 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring';

export function Webhooks() {
  const settings = useContext(WebhookSettingsContext);
  if (!settings) return null;
  const { state, retry } = settings;
  if (state.status === 'ready') return <WebhookList inventory={state.inventory} />;
  return (
    <SettingsSection title="Webhooks">
      {state.status === 'loading' ? (
        <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
          Loading webhooks…
        </p>
      ) : state.status === 'unavailable' ? (
        <SettingsRow label="Webhooks require a newer Throw server" />
      ) : (
        <SettingsRow
          label="Could not load webhooks"
          description="Check your connection and try again."
        >
          <Button type="button" variant="secondary" onClick={retry}>
            Retry
          </Button>
        </SettingsRow>
      )}
    </SettingsSection>
  );
}

function deliverySummary(webhook: Webhook) {
  if (!webhook.lastDeliveryAt) return 'No deliveries yet';
  const at = when.format(new Date(webhook.lastDeliveryAt));
  return webhook.lastDeliveryStatus === 'ok'
    ? `Delivered ${at}`
    : `Failed ${at}${webhook.lastError ? `: ${webhook.lastError}` : ''}`;
}

export function rowSummary(webhook: Webhook, scope: string) {
  if (!webhook.enabled) return `${scope} · Off`;
  const quiet = webhook.quietWindowSeconds
    ? ` · ${quietWindowLabel(webhook.quietWindowSeconds)} quiet window`
    : '';
  return `${scope}${quiet} · ${deliverySummary(webhook)}`;
}

/**
 * Why a webhook linked to an agent sends less than it says (THR-252): it follows only what the
 * agent may read, so nothing while the agent is paused and nothing in a project out of its
 * reach. `blocks`: the server refuses linking the agent to that project.
 */
export function reachIssue(
  agent: WebhookAgent | undefined,
  projectId: string | null,
  projects: Workspaces[number]['projects'],
) {
  if (!agent) return null;
  if (projectId && agent.projectIds && !agent.projectIds.includes(projectId)) {
    const project = projects.find(({ id }) => id === projectId);
    return {
      blocks: true,
      short: `@${agent.name} can’t reach ${project?.name ?? 'its project'}`,
      message: `@${agent.name} can’t reach ${project?.name ?? 'that project'}, so nothing there would wake it. Choose one of its projects, or change its access in Settings → Agents.`,
    };
  }
  if (agent.paused)
    return {
      blocks: false,
      short: `@${agent.name} is paused`,
      message: `@${agent.name} is paused, so this webhook sends nothing until you resume it.`,
    };
  return null;
}

/** A webhook's workspace, project and what it follows; `withWorkspace: false` leaves the first out. */
export function scopeOf(webhook: Webhook, workspaces: Workspaces, { withWorkspace = true } = {}) {
  const workspace = workspaces.find(({ id }) => id === webhook.workspaceId);
  if (!workspace) return null;
  const project = workspace.projects.find(({ id }) => id === webhook.projectId);
  const agent = webhook.mentionAgentId
    ? workspace.agents.find(({ id }) => id === webhook.mentionAgentId)
    : undefined;
  const who = agent ? `@${agent.name}` : 'an agent';
  const mentions = !webhook.mentionAgentId
    ? ''
    : webhook.agentTrigger === 'project_and_mentions'
      ? ` · Every change, and when ${who} is mentioned or replied to anywhere`
      : ` · When ${who} is mentioned or replied to`;
  const issue = reachIssue(agent, webhook.projectId, workspace.projects);
  const filters = filterSummary(webhook, project?.statuses ?? []);
  return {
    workspace,
    label: `${withWorkspace ? `${workspace.name} · ` : ''}${webhook.projectId ? (project?.name ?? 'Project in the trash') : 'All projects'}${mentions}${filters ? ` · ${filters}` : ''}${issue ? ` · ${issue.short}` : ''}`,
  };
}

/**
 * What a new webhook starts with: the agent whose card it was added from, which then stays fixed.
 * The name is the card's, as the list may not have the agent yet.
 */
export type WebhookPreset = { workspaceId: string; mentionAgentId: string; agentName: string };

export type Surface =
  | { kind: 'create'; preset?: WebhookPreset }
  | { kind: 'edit'; id: string }
  | { kind: 'delete'; webhook: Webhook }
  | { kind: 'secret'; webhook: Webhook; secret: string; title: string };

/**
 * The forms a webhook list opens: Settings → Webhooks, and each agent's card in Settings →
 * Agents (THR-252). Handed the settings' actions as props, since on a phone a
 * `ManagementSurface` draws them in the shell's drawer, outside the hub's contexts.
 */
export function WebhookSurfaces({
  surface,
  onSurface,
  inventory,
  settings,
}: {
  surface: Surface | null;
  onSurface: (surface: Surface | null) => void;
  inventory: WebhooksResponse;
  settings: Settings;
}) {
  const close = () => onSurface(null);
  const editing =
    surface?.kind === 'edit' ? inventory.webhooks.find(({ id }) => id === surface.id) : undefined;
  return (
    <>
      {surface?.kind === 'create' && (
        <CreateWebhook
          workspaces={inventory.workspaces}
          quietWindow={inventory.quietWindow}
          mentionTargets={inventory.mentionTargets}
          agentTriggers={inventory.agentTriggers}
          filters={inventory.filters}
          preset={surface.preset}
          onCreate={settings.added}
          onClose={close}
        />
      )}
      {editing && (
        <EditWebhook
          webhook={editing}
          workspaces={inventory.workspaces}
          quietWindow={inventory.quietWindow}
          mentionTargets={inventory.mentionTargets}
          agentTriggers={inventory.agentTriggers}
          filters={inventory.filters}
          onChange={settings.replaced}
          onRotated={(webhook, secret) => {
            settings.replaced(webhook);
            onSurface({ kind: 'secret', webhook, secret, title: 'Copy the new secret' });
          }}
          onDelete={() => onSurface({ kind: 'delete', webhook: editing })}
          onClose={close}
        />
      )}
      {surface?.kind === 'delete' && (
        <DeleteWebhook webhook={surface.webhook} onDelete={settings.removed} onClose={close} />
      )}
      {surface?.kind === 'secret' && (
        <ManagementSurface open title={surface.title} onClose={close} fit>
          <RevealSecret secret={surface.secret} onDone={close} />
        </ManagementSurface>
      )}
    </>
  );
}

function WebhookList({ inventory }: { inventory: WebhooksResponse }) {
  const settings = useContext(WebhookSettingsContext)!;
  const { refresh } = settings;
  // The hub keeps the list across Settings pages: read it again on arriving, for agents made
  // or renamed meanwhile, which the Sends field offers.
  useEffect(() => refresh(), [refresh]);
  const [surface, setSurface] = useState<Surface | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [error, setError] = useState('');

  async function toggle(webhook: Webhook, enabled: boolean) {
    setToggling(webhook.id);
    setError('');
    try {
      settings.replaced((await api.updateWebhook(webhook.id, { enabled })).webhook);
    } catch {
      setError(`Could not turn ${webhook.name} ${enabled ? 'on' : 'off'}. Try again.`);
    } finally {
      setToggling(null);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="Webhooks"
        description="Throw sends a signed notice when a workspace changes. The receiver reads what changed with MCP list_changes."
      >
        {inventory.webhooks.map((webhook) => {
          const scope = scopeOf(webhook, inventory.workspaces);
          return (
            <SettingsRow
              key={webhook.id}
              icon={WebhookIcon}
              label={<span className="break-all">{webhook.name}</span>}
              description={scope ? rowSummary(webhook, scope.label) : 'Workspace access ended'}
              below={
                scope && webhook.agentChanges.length > 0 ? (
                  <WebhookChanges
                    webhook={webhook}
                    workspaces={inventory.workspaces}
                    onChange={settings.replaced}
                  />
                ) : undefined
              }
            >
              {scope ? (
                <>
                  <Switch
                    aria-label={`Deliver to ${webhook.name}`}
                    checked={webhook.enabled}
                    disabled={toggling === webhook.id}
                    onCheckedChange={(enabled) => void toggle(webhook, enabled)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-11 shrink-0"
                    aria-label={`Edit ${webhook.name}`}
                    onClick={() => setSurface({ kind: 'edit', id: webhook.id })}
                  >
                    Edit
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  aria-label={`Delete ${webhook.name}`}
                  onClick={() => setSurface({ kind: 'delete', webhook })}
                >
                  Delete
                </Button>
              )}
            </SettingsRow>
          );
        })}
        {inventory.webhooks.length === 0 && <SettingsRow label="No webhooks" />}
        {inventory.workspaces.length > 0 && (
          <div className="px-4 py-2">
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 px-0"
              onClick={() => setSurface({ kind: 'create' })}
            >
              <Plus aria-hidden /> Create webhook
            </Button>
          </div>
        )}
      </SettingsSection>
      {error && (
        <p role="alert" className="px-4 text-destructive text-sm">
          {error}
        </p>
      )}

      <SettingsSection
        title="Verify a delivery"
        description="Compare in constant time, and use the delivery ID to ignore repeats."
      >
        <p className="px-4 py-3 text-sm">
          Each POST has <code className="font-mono">X-Throw-Event</code>,{' '}
          <code className="font-mono">X-Throw-Delivery</code> and{' '}
          <code className="font-mono">X-Throw-Signature</code>:{' '}
          <code className="font-mono">sha256=</code> and the hex HMAC-SHA256 of the raw body, keyed
          with the webhook’s signing secret.
        </p>
      </SettingsSection>

      <WebhookSurfaces
        surface={surface}
        onSurface={setSurface}
        inventory={inventory}
        settings={settings}
      />
    </div>
  );
}

function RevealSecret({ secret, onDone }: { secret: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const focus = useCallback((input: HTMLInputElement | null) => {
    field.current = input;
    input?.focus({ preventScroll: true });
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      field.current?.focus();
      field.current?.select();
    }
  }

  return (
    <div className="flex flex-col gap-4 px-4 pb-4">
      <p className="text-muted-foreground text-sm">
        Copy this signing secret now. Throw only shows it once.
      </p>
      <Input
        ref={focus}
        readOnly
        value={secret}
        className="font-mono"
        aria-label="Signing secret"
        spellCheck={false}
        autoComplete="off"
      />
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="secondary" onClick={() => void copy()}>
          <Copy aria-hidden /> {copied ? 'Copied' : 'Copy secret'}
        </Button>
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="font-medium text-sm">
        {label}
      </label>
      {children(id)}
    </div>
  );
}

function ProjectSelect({
  id,
  projects,
  value,
  onChange,
  disabled,
}: {
  id: string;
  projects: Workspaces[number]['projects'];
  value: string | null;
  onChange: (projectId: string | null) => void;
  disabled: boolean;
}) {
  return (
    <select
      id={id}
      value={value ?? ''}
      onChange={(event) => onChange(event.target.value || null)}
      className={selectClass}
      disabled={disabled}
    >
      <option value="">All projects</option>
      {projects.map((project) => (
        <option key={project.id} value={project.id}>
          {project.name} ({project.key})
        </option>
      ))}
      {value && !projects.some(({ id }) => id === value) && (
        <option value={value}>Project in the trash</option>
      )}
    </select>
  );
}

const linkHelp = (agent: string) =>
  `Wakes @${agent}, within its access: nothing while it is paused, nothing from a project it can’t reach, and never its own writes.`;

/**
 * Which of the user's agents a webhook is linked to (THR-216, THR-252), or none: one linked to an
 * agent wakes it, so it follows only what the agent may act on.
 */
function AgentSelect({
  agents,
  project,
  value,
  onChange,
  disabled,
}: {
  agents: Workspaces[number]['agents'];
  /** Whether the webhook is limited to one project. */
  project: boolean;
  value: string | null;
  onChange: (agentId: string | null) => void;
  disabled: boolean;
}) {
  const id = useId();
  const help = useId();
  const agent = agents.find((item) => item.id === value);
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="font-medium text-sm">
        Agent
      </label>
      <select
        id={id}
        value={value ?? ''}
        onChange={(event) => onChange(event.target.value || null)}
        className={selectClass}
        aria-describedby={help}
        disabled={disabled}
      >
        <option value="">None</option>
        {agents.map((item) => (
          <option key={item.id} value={item.id}>
            @{item.name}
            {item.paused ? ' (paused)' : ''}
          </option>
        ))}
        {value && !agent && <option value={value}>Its agent</option>}
      </select>
      <p id={help} className="text-muted-foreground text-sm">
        {value
          ? linkHelp(agent?.name ?? 'the agent')
          : `Sends every task, comment and project change in ${project ? 'the chosen project' : 'every project'}.`}
      </p>
    </div>
  );
}

/** A field shown as fixed text, for what the form does not let the user change. */
function FixedField({
  label,
  help,
  children,
}: {
  label: string;
  help: string;
  children: ReactNode;
}) {
  const helpId = useId();
  return (
    <fieldset aria-describedby={helpId} className="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
      <legend className="mb-2 p-0 font-medium text-sm">{label}</legend>
      <p className="rounded-md border border-input px-3 py-2 text-sm">{children}</p>
      <p id={helpId} className="text-muted-foreground text-sm">
        {help}
      </p>
    </fieldset>
  );
}

/**
 * The agent a webhook added from its card is linked to, fixed: a webhook made there is that
 * agent's, and unlinking it is an edit away.
 */
function LinkedAgent({ name, paused }: { name: string; paused: boolean }) {
  return (
    <FixedField label="Agent" help={linkHelp(name)}>
      @{name}
      {paused ? ' (paused)' : ''}
    </FixedField>
  );
}

/**
 * What a webhook linked to an agent sends (THR-252). With a project: every change there with the
 * agent's mentions and replies anywhere, so one webhook wakes an agent that looks after a
 * project, or those mentions in the project alone. Without one, or from a server that cannot
 * combine them, only its mentions and replies.
 */
function AgentSends({
  agent,
  project,
  agentTriggers,
  value,
  onChange,
  disabled,
}: {
  agent: string;
  /** The webhook's project's name, if it has one. */
  project: string | null;
  /** The server combines a project's changes with the agent's mentions. */
  agentTriggers: boolean;
  value: WebhookAgentTrigger;
  onChange: (trigger: WebhookAgentTrigger) => void;
  disabled: boolean;
}) {
  const id = useId();
  const help = useId();
  if (!project)
    return (
      <FixedField
        label="Sends"
        help={`Comments in any project @${agent} can reach that mention it or reply to one of its comments.${agentTriggers ? ' Choose a project to also send every change in it.' : ''}`}
      >
        Mentions and replies anywhere it can reach
      </FixedField>
    );
  if (!agentTriggers)
    return (
      <FixedField
        label="Sends"
        help={`Comments in ${project} that mention @${agent} or reply to one of its comments, if it can reach ${project}.`}
      >
        Mentions and replies in {project}
      </FixedField>
    );
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="font-medium text-sm">
        Sends
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value as WebhookAgentTrigger)}
        className={selectClass}
        aria-describedby={help}
        disabled={disabled}
      >
        <option value="project_and_mentions">
          Every change in {project}, and mentions and replies anywhere
        </option>
        <option value="mentions">Only mentions and replies in {project}</option>
      </select>
      <p id={help} className="text-muted-foreground text-sm">
        {value === 'project_and_mentions'
          ? `Every task, comment and project change in ${project}, and any comment elsewhere that mentions @${agent} or replies to one of its comments. A mention in ${project} is sent once.`
          : `Only comments in ${project} that mention @${agent} or reply to one of its comments.`}
      </p>
    </div>
  );
}

function ReachNotice({ issue }: { issue: ReturnType<typeof reachIssue> }) {
  if (!issue) return null;
  return (
    <p
      role={issue.blocks ? 'alert' : 'status'}
      className={issue.blocks ? 'text-destructive text-sm' : 'text-muted-foreground text-sm'}
    >
      {issue.message}
    </p>
  );
}

function IgnoreTokenWrites({
  checked,
  onChange,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="font-medium text-sm">
          Ignore agent writes
        </label>
        <p className="text-muted-foreground text-sm">Skip changes made through MCP tokens.</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} />
    </div>
  );
}

function QuietWindow({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (seconds: number) => void;
  disabled: boolean;
}) {
  const id = useId();
  const help = useId();
  const presets: readonly number[] = WEBHOOK_QUIET_WINDOW_PRESETS;
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="font-medium text-sm">
        Quiet window
      </label>
      <select
        id={id}
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        className={selectClass}
        aria-describedby={help}
        disabled={disabled}
      >
        {[...presets, ...(presets.includes(value) ? [] : [value])].map((seconds) => (
          <option key={seconds} value={seconds}>
            {seconds ? `Wait ${quietWindowLabel(seconds)}` : 'Send at once'}
          </option>
        ))}
      </select>
      <p id={help} className="text-muted-foreground text-sm">
        {value
          ? 'Waits until nothing this webhook follows has changed for this long, so editing any task, comment or project starts the wait again. Then it sends one notice per task or project and one per comment. Task changes that are undone send nothing, and a new task still titled “New task” waits until it is named or changed.'
          : 'Sends a notice for every change as it happens.'}
      </p>
    </div>
  );
}

function CreateWebhook({
  workspaces,
  quietWindow,
  mentionTargets,
  agentTriggers,
  filters: filtersSupported,
  preset,
  onCreate,
  onClose,
}: {
  workspaces: Workspaces;
  quietWindow: boolean;
  mentionTargets: boolean;
  agentTriggers: boolean;
  /** The server takes filters (THR-165). */
  filters: boolean;
  /** Starts linked to an agent, in its workspace, which then stays fixed. */
  preset?: WebhookPreset;
  onCreate: (webhook: Webhook) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [workspaceId, setWorkspaceId] = useState(preset?.workspaceId ?? workspaces[0]?.id ?? '');
  const [projectId, setProjectId] = useState<string | null>(null);
  const [mentionAgentId, setMentionAgentId] = useState<string | null>(
    preset?.mentionAgentId ?? null,
  );
  // A webhook linked to an agent and a project wakes it for both unless told otherwise.
  const [agentTrigger, setAgentTrigger] = useState<WebhookAgentTrigger>('project_and_mentions');
  const [ignoreTokenWrites, setIgnoreTokenWrites] = useState(true);
  const [quietWindowSeconds, setQuietWindowSeconds] = useState(0);
  const [filters, setFilters] = useState<FilterValue>(noFilters);
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nameField = useRef<HTMLInputElement>(null);
  const workspace = workspaces.find(({ id }) => id === workspaceId);
  const projects = workspace?.projects ?? [];
  const agents = workspace?.agents ?? [];
  const agent = agents.find(({ id }) => id === mentionAgentId);
  const agentName = agent?.name ?? preset?.agentName;
  const project = projects.find(({ id }) => id === projectId);
  const trigger = mentionAgentId && agentName && project ? agentTrigger : 'mentions';
  const issue = agentTriggers ? reachIssue(agent, projectId, projects) : null;
  // An agent's mentions alone are never filtered.
  const filtering = filtersSupported && !(mentionAgentId && trigger === 'mentions');
  const incomplete = filtering && filterIssue(filters) !== null;
  const close = () => {
    if (!busy) onClose();
  };
  const chooseProject = (next: string | null) => {
    setProjectId(next);
    // Statuses are the project's own.
    setFilters((current) => ({ ...current, statusIds: null }));
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || secret || issue?.blocks || incomplete) return;
    const body = createWebhookSchema.safeParse({
      name,
      url,
      workspaceId,
      projectId,
      ignoreTokenWrites,
      // An older server refuses the field, so it is sent only to one that lists support.
      ...(quietWindow ? { quietWindowSeconds } : {}),
      ...(mentionTargets && mentionAgentId ? { mentionAgentId } : {}),
      ...(agentTriggers && mentionTargets && mentionAgentId ? { agentTrigger: trigger } : {}),
      ...(filtering ? filters : {}),
    });
    if (!body.success) {
      setError(
        webhookUrlSchema.safeParse(url).success
          ? 'Enter a name and choose a workspace.'
          : 'Enter a full URL, starting with https://',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await api.createWebhook(body.data);
      onCreate(created.webhook);
      setSecret(created.secret);
    } catch (failure) {
      setError(webhookErrorMessage(failure, 'Could not create the webhook. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <ManagementSurface
      open
      title={secret ? 'Copy your signing secret' : 'Create webhook'}
      onClose={close}
      initialFocusRef={secret ? undefined : nameField}
      fit
    >
      {secret ? (
        <RevealSecret secret={secret} onDone={onClose} />
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4 px-4 pb-4">
          <Field label="Name">
            {(id) => (
              <Input
                id={id}
                ref={nameField}
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="off"
                placeholder="For example, agent wake-up"
                maxLength={80}
                required
                disabled={busy}
              />
            )}
          </Field>
          <Field label="Receiver URL">
            {(id) => (
              <Input
                id={id}
                type="url"
                inputMode="url"
                value={url}
                onChange={(event) => setUrl(event.target.value)}
                autoComplete="off"
                spellCheck={false}
                placeholder="https://"
                required
                disabled={busy}
              />
            )}
          </Field>
          {!preset && (
            <Field label="Workspace">
              {(id) => (
                <select
                  id={id}
                  value={workspaceId}
                  onChange={(event) => {
                    setWorkspaceId(event.target.value);
                    chooseProject(null);
                    setMentionAgentId(null);
                  }}
                  className={selectClass}
                  required
                  disabled={busy}
                >
                  {workspaces.map((workspace) => (
                    <option key={workspace.id} value={workspace.id}>
                      {workspace.name}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          {preset ? (
            <LinkedAgent name={preset.agentName} paused={agent?.paused ?? false} />
          ) : (
            mentionTargets &&
            agents.length > 0 && (
              <AgentSelect
                agents={agents}
                project={projectId !== null}
                value={mentionAgentId}
                onChange={setMentionAgentId}
                disabled={busy}
              />
            )
          )}
          <Field label="Project">
            {(id) => (
              <ProjectSelect
                id={id}
                projects={projects}
                value={projectId}
                onChange={chooseProject}
                disabled={busy}
              />
            )}
          </Field>
          {mentionAgentId && agentName && (
            <AgentSends
              agent={agentName}
              project={project?.name ?? null}
              agentTriggers={agentTriggers}
              value={trigger}
              onChange={setAgentTrigger}
              disabled={busy}
            />
          )}
          <ReachNotice issue={issue} />
          {filtering && (
            <WebhookFilters
              value={filters}
              onChange={setFilters}
              project={project?.name ?? null}
              statuses={project?.statuses ?? []}
              agent={mentionAgentId ? (agentName ?? null) : null}
              disabled={busy}
            />
          )}
          <IgnoreTokenWrites
            checked={ignoreTokenWrites}
            onChange={setIgnoreTokenWrites}
            disabled={busy}
          />
          {quietWindow && (
            <QuietWindow
              value={quietWindowSeconds}
              onChange={setQuietWindowSeconds}
              disabled={busy}
            />
          )}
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
              type="submit"
              disabled={busy || !name.trim() || !url.trim() || issue?.blocks === true || incomplete}
            >
              {busy ? 'Creating…' : 'Create webhook'}
            </Button>
          </div>
        </form>
      )}
    </ManagementSurface>
  );
}

function EditWebhook({
  webhook,
  workspaces,
  quietWindow,
  mentionTargets,
  agentTriggers,
  filters: filtersSupported,
  onChange,
  onRotated,
  onDelete,
  onClose,
}: {
  webhook: Webhook;
  workspaces: Workspaces;
  quietWindow: boolean;
  mentionTargets: boolean;
  agentTriggers: boolean;
  filters: boolean;
  onChange: (webhook: Webhook) => void;
  onRotated: (webhook: Webhook, secret: string) => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(webhook.name);
  const [url, setUrl] = useState(webhook.url);
  const [projectId, setProjectId] = useState(webhook.projectId);
  const [mentionAgentId, setMentionAgentId] = useState(webhook.mentionAgentId);
  const [agentTrigger, setAgentTrigger] = useState(webhook.agentTrigger);
  const [ignoreTokenWrites, setIgnoreTokenWrites] = useState(webhook.ignoreTokenWrites);
  const [quietWindowSeconds, setQuietWindowSeconds] = useState(webhook.quietWindowSeconds);
  const [filters, setFilters] = useState(() => filtersOf(webhook));
  const [busy, setBusy] = useState<'save' | 'test' | 'secret' | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState('');
  const workspace = workspaces.find(({ id }) => id === webhook.workspaceId);
  const projects = workspace?.projects ?? [];
  const agent = workspace?.agents.find(({ id }) => id === mentionAgentId);
  const project = projects.find(({ id }) => id === projectId);
  // Without both an agent and a project there is nothing to combine; the server agrees.
  const trigger = mentionAgentId && projectId ? agentTrigger : 'mentions';
  // An agent's mentions alone are never filtered, and the server clears what they had.
  const filtering = filtersSupported && !(mentionAgentId && trigger === 'mentions');
  const effective: FilterValue = filtering
    ? { ...filters, statusIds: projectId ? filters.statusIds : null }
    : { ...noFilters, ignoreIntegrationWrites: filters.ignoreIntegrationWrites };
  const filterChanges = filtersSupported ? changedFilters(effective, webhook) : {};
  const incomplete =
    filtering && Object.keys(filterChanges).length > 0 && filterIssue(effective) !== null;
  const close = () => {
    if (!busy) onClose();
  };
  const chooseProject = (next: string | null) => {
    setProjectId(next);
    // Statuses are the project's own: the webhook's come back with its project.
    setFilters((current) => ({
      ...current,
      statusIds: next === webhook.projectId ? webhook.statusIds : null,
    }));
  };

  const changes: UpdateWebhook = {
    ...(name.trim() !== webhook.name ? { name } : {}),
    ...(url.trim() !== webhook.url ? { url } : {}),
    ...(projectId !== webhook.projectId ? { projectId } : {}),
    ...(mentionAgentId !== webhook.mentionAgentId ? { mentionAgentId } : {}),
    ...(agentTriggers && trigger !== webhook.agentTrigger ? { agentTrigger: trigger } : {}),
    ...(ignoreTokenWrites !== webhook.ignoreTokenWrites ? { ignoreTokenWrites } : {}),
    ...(quietWindowSeconds !== webhook.quietWindowSeconds ? { quietWindowSeconds } : {}),
    ...filterChanges,
  };
  const dirty = Object.keys(changes).length > 0;
  const issue = agentTriggers ? reachIssue(agent, projectId, projects) : null;
  // A webhook left out of its agent's reach since may still be renamed; a new target may not.
  const retargeted =
    changes.projectId !== undefined ||
    changes.mentionAgentId !== undefined ||
    changes.agentTrigger !== undefined;
  const refused = (issue?.blocks === true && retargeted) || incomplete;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !dirty || refused) return;
    const body = updateWebhookSchema.safeParse(changes);
    if (!body.success) {
      setError(
        changes.url === undefined || webhookUrlSchema.safeParse(changes.url).success
          ? 'Enter a name.'
          : 'Enter a full URL, starting with https://',
      );
      return;
    }
    setBusy('save');
    setError('');
    try {
      onChange((await api.updateWebhook(webhook.id, body.data)).webhook);
      onClose();
    } catch (failure) {
      setError(webhookErrorMessage(failure, 'Could not save the webhook. Try again.'));
    } finally {
      setBusy(null);
    }
  }

  async function sendTest() {
    setBusy('test');
    setError('');
    setResult('');
    try {
      const outcome = await api.testWebhook(webhook.id);
      onChange(outcome.webhook);
      setResult(
        outcome.ok
          ? `Test delivered (HTTP ${outcome.responseStatus})`
          : `Test failed: ${outcome.error ?? 'unknown error'}`,
      );
    } catch {
      setError('Could not send the test. Try again.');
    } finally {
      setBusy(null);
    }
  }

  async function rotate() {
    setBusy('secret');
    setError('');
    try {
      const rotated = await api.rotateWebhookSecret(webhook.id);
      setBusy(null);
      onRotated(rotated.webhook, rotated.secret);
    } catch {
      setError('Could not make a new secret. Try again.');
      setBusy(null);
    }
  }

  return (
    <ManagementSurface open title="Edit webhook" onClose={close} fit>
      <form onSubmit={save} className="flex flex-col gap-4 px-4 pb-4">
        <Field label="Name">
          {(id) => (
            <Input
              id={id}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              maxLength={80}
              required
              disabled={busy !== null}
            />
          )}
        </Field>
        <Field label="Receiver URL">
          {(id) => (
            <Input
              id={id}
              type="url"
              inputMode="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              autoComplete="off"
              spellCheck={false}
              required
              disabled={busy !== null}
            />
          )}
        </Field>
        {mentionTargets && (workspace?.agents.length || webhook.mentionAgentId) ? (
          <AgentSelect
            agents={workspace?.agents ?? []}
            project={projectId !== null}
            value={mentionAgentId}
            onChange={setMentionAgentId}
            disabled={busy !== null}
          />
        ) : null}
        <Field label={`Project in ${workspace?.name ?? 'the workspace'}`}>
          {(id) => (
            <ProjectSelect
              id={id}
              projects={projects}
              value={projectId}
              onChange={chooseProject}
              disabled={busy !== null}
            />
          )}
        </Field>
        {mentionTargets && mentionAgentId && (
          <AgentSends
            agent={agent?.name ?? 'the agent'}
            project={project?.name ?? (projectId ? 'its project' : null)}
            agentTriggers={agentTriggers}
            value={trigger}
            onChange={setAgentTrigger}
            disabled={busy !== null}
          />
        )}
        <ReachNotice issue={issue} />
        {filtering && (
          <WebhookFilters
            value={filters}
            onChange={setFilters}
            project={projectId ? (project?.name ?? 'its project') : null}
            statuses={project?.statuses ?? []}
            agent={mentionAgentId ? (agent?.name ?? 'the agent') : null}
            disabled={busy !== null}
          />
        )}
        <IgnoreTokenWrites
          checked={ignoreTokenWrites}
          onChange={setIgnoreTokenWrites}
          disabled={busy !== null}
        />
        {quietWindow && (
          <QuietWindow
            value={quietWindowSeconds}
            onChange={setQuietWindowSeconds}
            disabled={busy !== null}
          />
        )}
        <div className="flex flex-col gap-1 rounded-xl bg-foreground/[0.05] px-3 py-2 text-sm">
          <p className="font-medium">Last delivery</p>
          <p className="break-words text-muted-foreground">{deliverySummary(webhook)}</p>
          {result && (
            <p role="status" className="break-words">
              {result}
            </p>
          )}
        </div>
        {confirmRotate ? (
          <div className="flex flex-col gap-2 rounded-xl border border-border px-3 py-2 text-sm">
            <p>Receivers that check the old secret will reject deliveries until you update them.</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={busy !== null}
                onClick={() => setConfirmRotate(false)}
              >
                Keep secret
              </Button>
              <Button type="button" disabled={busy !== null} onClick={() => void rotate()}>
                {busy === 'secret' ? 'Making…' : 'Make new secret'}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => void sendTest()}
            >
              {busy === 'test' ? 'Sending…' : 'Send test'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={busy !== null}
              onClick={() => setConfirmRotate(true)}
            >
              New secret
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="text-destructive"
              disabled={busy !== null}
              onClick={onDelete}
            >
              Delete
            </Button>
          </div>
        )}
        {error && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy !== null} onClick={close}>
            {dirty ? 'Cancel' : 'Done'}
          </Button>
          {dirty && (
            <Button
              type="submit"
              disabled={busy !== null || !name.trim() || !url.trim() || refused}
            >
              {busy === 'save' ? 'Saving…' : 'Save'}
            </Button>
          )}
        </div>
      </form>
    </ManagementSurface>
  );
}

function DeleteWebhook({
  webhook,
  onDelete,
  onClose,
}: {
  webhook: Webhook;
  onDelete: (id: string) => void;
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
      await api.deleteWebhook(webhook.id);
      onDelete(webhook.id);
      onClose();
    } catch {
      setError('Could not delete the webhook. Try again.');
      setBusy(false);
    }
  }

  return (
    <ManagementSurface open title="Delete webhook" onClose={close} fit>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <p className="break-words text-muted-foreground text-sm">
          “{webhook.name}” stops receiving deliveries, including any still queued.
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
            {busy ? 'Deleting…' : 'Delete webhook'}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

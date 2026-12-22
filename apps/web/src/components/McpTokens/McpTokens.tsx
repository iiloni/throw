import {
  type AgentGrant,
  createMcpTokenSchema,
  type McpToken,
  type McpTokensResponse,
  updateMcpTokenSchema,
} from '@throw/shared';
import { Copy, KeyRound, Plus } from 'lucide-react';
import { type FormEvent, useCallback, useContext, useId, useRef, useState } from 'react';
import {
  AgentGrantBadge,
  AgentScopePicker,
  grantFieldsOf,
  grantPickReady,
  initialGrantPick,
} from '@/components/AgentPicker/AgentScopePicker';
import { ChangeAgents } from '@/components/AgentPicker/ChangeAgents';
import { InstructionPermission } from '@/components/AgentPicker/InstructionPermission';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ApiError, api } from '@/lib/api';
import {
  CompatibilityError,
  ensureMultiAgentTokensSupport,
  useMultiAgentTokensSupport,
} from '@/lib/compatibility';
import { agentOf, grantOf, McpSettingsContext } from '@/lib/mcpSettings';
import { getServerUrl } from '@/lib/serverUrl';

export function McpTokens() {
  const settings = useContext(McpSettingsContext);
  if (!settings) return null;
  const { state, retry, added, regranted, renamed, removed } = settings;
  if (state.status === 'ready')
    return (
      <TokenList
        inventory={state.inventory}
        onCreate={added}
        onRegrant={regranted}
        onRename={renamed}
        onRevoke={removed}
      />
    );
  return (
    <SettingsSection title="MCP tokens">
      {state.status === 'loading' ? (
        <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
          Loading MCP tokens…
        </p>
      ) : state.status === 'unavailable' ? (
        <SettingsRow label="MCP tokens require a newer Throw server" />
      ) : (
        <SettingsRow
          label="Could not load MCP tokens"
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

type Created = (token: McpToken, agents?: McpTokensResponse['agents'], grant?: AgentGrant) => void;

function TokenList({
  inventory,
  onCreate,
  onRegrant,
  onRename,
  onRevoke,
}: {
  inventory: McpTokensResponse;
  onCreate: Created;
  onRegrant: (grant: AgentGrant) => void;
  onRename: (token: McpToken) => void;
  onRevoke: (id: string) => void;
}) {
  const multi = useMultiAgentTokensSupport();
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<McpToken | null>(null);
  const [regranting, setRegranting] = useState<McpToken | null>(null);
  const [revoking, setRevoking] = useState<McpToken | null>(null);
  const endpoint = `${getServerUrl()}/api/mcp`;
  const workspaceNames = new Map(inventory.workspaces.map(({ id, name }) => [id, name]));
  const agentsIn = (workspaceId: string) =>
    inventory.agents?.filter((agent) => agent.workspaceId === workspaceId) ?? [];
  // A token's machine, then the agent it acts as (THR-201) where the server names it apart.
  // Where it shares tokens among agents (THR-237), a badge under the row says which.
  const tokenLine = (token: McpToken) => {
    const workspace = workspaceNames.get(token.workspaceId) ?? 'Workspace access ended';
    if (grantBadge(token)) return workspace;
    const agent = agentOf(inventory, token.id);
    return agent ? `${workspace} · as ${agent.name}` : workspace;
  };
  const grantBadge = (token: McpToken) => {
    const grant = inventory.agents && grantOf(inventory.agentGrants, token.id);
    if (!grant) return null;
    return (
      <AgentGrantBadge
        grant={grant}
        agents={agentsIn(token.workspaceId)}
        onChange={
          multi && workspaceNames.has(token.workspaceId) ? () => setRegranting(token) : undefined
        }
        changeLabel={`Change agents for ${token.name}`}
      />
    );
  };
  const regrant = regranting && grantOf(inventory.agentGrants, regranting.id);

  return (
    <div className="flex flex-col gap-6">
      <SettingsSection
        title="MCP tokens"
        description={
          <>
            A token lets a client manage tasks, projects, statuses and tags in one workspace.{' '}
            <InstructionPermission />
          </>
        }
      >
        {inventory.tokens.map((token) => (
          <SettingsRow
            key={token.id}
            icon={KeyRound}
            label={<span className="break-all">{token.name}</span>}
            description={tokenLine(token)}
            below={grantBadge(token)}
          >
            {inventory.canRename && (
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 shrink-0"
                aria-label={`Rename ${token.name}`}
                onClick={() => setRenaming(token)}
              >
                Rename
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 shrink-0"
              aria-label={`Revoke ${token.name}`}
              onClick={() => setRevoking(token)}
            >
              Revoke
            </Button>
          </SettingsRow>
        ))}
        {inventory.tokens.length === 0 && <SettingsRow label="No MCP tokens" />}
        {inventory.workspaces.length > 0 && (
          <div className="px-4 py-2">
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 px-0"
              onClick={() => setCreating(true)}
            >
              <Plus aria-hidden /> Create token
            </Button>
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title="Connect a client"
        description="Use Streamable HTTP. An app that supports sign-in asks you for access; any other sends a token as a bearer credential."
      >
        <p className="select-all break-all px-4 py-3 font-mono text-sm">{endpoint}</p>
      </SettingsSection>

      {creating && (
        <CreateToken
          workspaces={inventory.workspaces}
          agents={inventory.agents}
          onCreate={onCreate}
          onClose={() => setCreating(false)}
        />
      )}
      {regranting && regrant && (
        <ChangeAgents
          kind="token"
          name={regranting.name}
          grant={regrant}
          agents={agentsIn(regranting.workspaceId)}
          onSave={async (fields) => {
            await api.updateMcpToken(regranting.id, fields);
          }}
          onSaved={onRegrant}
          onGone={() => onRevoke(regranting.id)}
          onClose={() => setRegranting(null)}
        />
      )}
      {renaming && (
        <RenameToken
          token={renaming}
          onRename={onRename}
          onRevoked={onRevoke}
          onClose={() => setRenaming(null)}
        />
      )}
      {revoking && (
        <RevokeToken token={revoking} onRevoke={onRevoke} onClose={() => setRevoking(null)} />
      )}
    </div>
  );
}

function CreateToken({
  workspaces,
  agents,
  onCreate,
  onClose,
}: {
  workspaces: McpTokensResponse['workspaces'];
  /** Absent from a server whose agents are named by their tokens; then none is chosen. */
  agents: McpTokensResponse['agents'];
  onCreate: Created;
  onClose: () => void;
}) {
  const multi = useMultiAgentTokensSupport();
  const [name, setName] = useState('');
  const [workspaceId, setWorkspaceId] = useState(workspaces[0]?.id ?? '');
  const [grantPick, setGrantPick] = useState(initialGrantPick);
  const workspaceAgents = agents?.filter((agent) => agent.workspaceId === workspaceId);
  // Shared among agents only where the server takes it and there are agents to share it among.
  const sharing = multi && !!workspaceAgents?.length;
  const ready = !sharing || grantPickReady(grantPick);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const nameId = useId();
  const nameField = useRef<HTMLInputElement>(null);
  const secretField = useRef<HTMLInputElement>(null);
  const focusSecret = useCallback((field: HTMLInputElement | null) => {
    secretField.current = field;
    field?.focus({ preventScroll: true });
  }, []);
  const close = () => {
    if (!busy) onClose();
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || token) return;
    const body = createMcpTokenSchema.safeParse({
      name,
      workspaceId,
      ...(workspaceAgents ? grantFieldsOf(grantPick, name, sharing) : {}),
    });
    if (!body.success) {
      setError(
        ready
          ? 'Enter a token name, choose a workspace, and name its agent in one line.'
          : 'Choose the agents it may act as.',
      );
      return;
    }
    setBusy(true);
    setError('');
    try {
      // Asked afresh: a form opened before the server changed could send fields it refuses.
      if (sharing) await ensureMultiAgentTokensSupport(true);
      const created = await api.createMcpToken(body.data);
      onCreate(created.metadata, created.agents, created.agentGrant);
      setToken(created.token);
    } catch (failure) {
      setError(
        failure instanceof CompatibilityError && failure.issue === 'server-too-old'
          ? 'Sharing among agents needs a newer Throw server.'
          : 'Could not create the token. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      secretField.current?.focus();
      secretField.current?.select();
    }
  }

  return (
    <ManagementSurface
      open
      title={token ? 'Copy your token' : 'Create MCP token'}
      onClose={close}
      initialFocusRef={token ? undefined : nameField}
      fit
    >
      {token ? (
        <div className="flex flex-col gap-4 px-4 pb-4">
          <p className="text-muted-foreground text-sm">
            Copy this token now. Throw only shows it once.
          </p>
          <Input
            ref={focusSecret}
            readOnly
            value={token}
            className="font-mono"
            aria-label="MCP token"
            spellCheck={false}
            autoComplete="off"
          />
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => void copy()}>
              <Copy aria-hidden /> {copied ? 'Copied' : 'Copy token'}
            </Button>
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="flex flex-col gap-4 px-4 pb-4">
          <label htmlFor={nameId} className="flex flex-col gap-2 text-sm font-medium">
            Token name
            <span className="font-normal text-muted-foreground text-xs">
              The machine or app it is for. Its agent is who it acts as.
            </span>
            <Input
              id={nameId}
              ref={nameField}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              placeholder="For example, T3 Code laptop"
              maxLength={80}
              required
              disabled={busy}
            />
          </label>
          <label className="flex flex-col gap-2 text-sm font-medium">
            Workspace
            <select
              value={workspaceId}
              onChange={(event) => {
                setWorkspaceId(event.target.value);
                setGrantPick(initialGrantPick());
              }}
              className="min-h-11 rounded-lg border border-input bg-background px-3 text-base focus-visible:outline-2 focus-visible:outline-ring"
              required
              disabled={busy}
            >
              {workspaces.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
          {workspaceAgents && (
            <AgentScopePicker
              agents={workspaceAgents}
              tokenName={name}
              value={grantPick}
              onChange={(pick) => {
                setGrantPick(pick);
                setError('');
              }}
              multi={multi}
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
            <Button type="submit" disabled={busy || !name.trim() || !ready}>
              {busy ? 'Creating…' : 'Create token'}
            </Button>
          </div>
        </form>
      )}
    </ManagementSurface>
  );
}

function RenameToken({
  token,
  onRename,
  onRevoked,
  onClose,
}: {
  token: McpToken;
  onRename: (token: McpToken) => void;
  /** The token was revoked elsewhere, so the list drops it. */
  onRevoked: (id: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(token.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revoked, setRevoked] = useState(false);
  const nameId = useId();
  const errorId = useId();
  const nameField = useRef<HTMLInputElement>(null);
  const selected = useRef(false);
  const close = () => {
    if (!busy) onClose();
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || revoked) return;
    const body = updateMcpTokenSchema.safeParse({ name });
    if (!body.success) {
      setError('Enter a name of up to 80 characters.');
      return;
    }
    if (body.data.name === token.name) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      onRename(await api.updateMcpToken(token.id, body.data));
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) {
        onRevoked(token.id);
        setRevoked(true);
        setError('This token has been revoked.');
      } else {
        setError('Could not rename the token. Check your connection and try again.');
      }
      setBusy(false);
    }
  }

  return (
    <ManagementSurface
      open
      title="Rename MCP token"
      onClose={close}
      initialFocusRef={nameField}
      fit
    >
      <form onSubmit={submit} className="flex flex-col gap-4 px-4 pb-4">
        <label htmlFor={nameId} className="flex flex-col gap-2 text-sm font-medium">
          Token name
          <Input
            id={nameId}
            ref={nameField}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setError('');
            }}
            // The whole name is selected on arrival, so typing replaces it.
            onFocus={(event) => {
              if (selected.current) return;
              selected.current = true;
              event.currentTarget.select();
            }}
            autoComplete="off"
            maxLength={80}
            required
            disabled={busy || revoked}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? errorId : undefined}
          />
        </label>
        <p className="break-words text-muted-foreground text-sm">
          Clients keep their access and their agent. Their changes from now on show the new name.
        </p>
        {error && (
          <p id={errorId} role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button type="submit" disabled={busy || revoked || !name.trim()}>
            {busy ? 'Renaming…' : 'Rename token'}
          </Button>
        </div>
      </form>
    </ManagementSurface>
  );
}

function RevokeToken({
  token,
  onRevoke,
  onClose,
}: {
  token: McpToken;
  onRevoke: (id: string) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (!busy) onClose();
  };

  async function revoke() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await api.revokeMcpToken(token.id);
      onRevoke(token.id);
      onClose();
    } catch {
      setError('Could not revoke the token. Try again.');
      setBusy(false);
    }
  }

  return (
    <ManagementSurface open title="Revoke MCP token" onClose={close} fit>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <p className="break-words text-muted-foreground text-sm">
          Clients using “{token.name}” will lose access on their next request.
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
          <Button type="button" variant="destructive" disabled={busy} onClick={() => void revoke()}>
            {busy ? 'Revoking…' : 'Revoke token'}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

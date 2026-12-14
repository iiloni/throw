import { type AgentGrant, type OauthGrant, oauthClientDomain } from '@throw/shared';
import { AppWindow } from 'lucide-react';
import { useContext, useEffect, useRef, useState } from 'react';
import { AgentGrantBadge } from '@/components/AgentPicker/AgentScopePicker';
import { ChangeAgents } from '@/components/AgentPicker/ChangeAgents';
import { InstructionPermission } from '@/components/AgentPicker/InstructionPermission';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { SettingsRow, SettingsSection } from '@/components/SettingsSection/SettingsSection';
import { Button } from '@/components/ui/button';
import { ApiError, api } from '@/lib/api';
import { useMultiAgentTokensSupport } from '@/lib/compatibility';
import {
  agentOf,
  grantOf,
  McpSettingsContext,
  refreshConnected,
  withGrant,
} from '@/lib/mcpSettings';

type State =
  | { status: 'loading' | 'unavailable' | 'error' }
  /** `agentGrants` say which agents each acts as (THR-237); empty from an older server. */
  | { status: 'ready'; grants: OauthGrant[]; agentGrants: AgentGrant[] };

const day = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
const when = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** The apps that signed in to a workspace through OAuth (ADR 0014), beside the static tokens. */
export function ConnectedApps() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [revoking, setRevoking] = useState<OauthGrant | null>(null);
  const [regranting, setRegranting] = useState<OauthGrant | null>(null);
  const workspaceName = useWorkspaceName();
  const agentName = useAgentName();
  const multi = useMultiAgentTokensSupport();
  const mcp = useContext(McpSettingsContext);
  // The person's agents, from the token list beside these apps; absent from an older server.
  const agents = mcp?.state.status === 'ready' ? mcp.state.inventory.agents : undefined;
  const agentsIn = (workspaceId: string) =>
    agents?.filter((agent) => agent.workspaceId === workspaceId) ?? [];
  const agentGrants = state.status === 'ready' ? state.agentGrants : [];
  // Each local change counts, so a re-read that a later change overtook is dropped.
  const edits = useRef(0);
  const drop = ({ id, workspaceId }: OauthGrant) => {
    edits.current += 1;
    setState((current) =>
      current.status === 'ready'
        ? { ...current, grants: current.grants.filter((grant) => grant.id !== id) }
        : current,
    );
    refreshConnected(workspaceId);
  };
  /** The badge for an app's agents, where the server shares apps among them. */
  const badge = (grant: OauthGrant) => {
    const agentGrant = agents && grantOf(agentGrants, grant.id);
    if (!agentGrant) return null;
    const reachable = workspaceName(grant) !== 'Workspace access ended';
    return (
      <AgentGrantBadge
        grant={agentGrant}
        agents={agentsIn(grant.workspaceId)}
        onChange={multi && reachable ? () => setRegranting(grant) : undefined}
        changeLabel={`Change agents for ${grant.name}`}
      />
    );
  };
  const regrant = regranting && grantOf(agentGrants, regranting.id);

  useEffect(() => {
    if (state.status !== 'loading') return;
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), 10_000);
    let left = false;
    void api
      .oauthGrants(abort.signal)
      .then(
        ({ grants, agentGrants }) => {
          if (!left) setState({ status: 'ready', grants, agentGrants: agentGrants ?? [] });
        },
        (error: unknown) => {
          if (left) return;
          const missing = error instanceof ApiError && error.status === 404;
          setState({ status: missing ? 'unavailable' : 'error' });
        },
      )
      .finally(() => window.clearTimeout(timeout));
    return () => {
      left = true;
      window.clearTimeout(timeout);
      abort.abort();
    };
  }, [state.status]);

  // A server without OAuth has no apps to connect; its tokens are still listed below.
  if (state.status === 'unavailable') return null;

  return (
    <>
      <SettingsSection
        title="Connected apps"
        description={
          <>
            Apps you approved when they asked to sign in. Each can read its workspace and change
            tasks, comments, projects, statuses, tags and GitHub links and releases there.{' '}
            <InstructionPermission />
          </>
        }
      >
        {state.status === 'ready' ? (
          state.grants.length === 0 ? (
            <SettingsRow label="No connected apps" />
          ) : (
            state.grants.map((grant) => (
              <SettingsRow
                key={grant.id}
                icon={AppWindow}
                label={<span className="break-words">{grant.name}</span>}
                description={
                  <GrantDetails
                    grant={grant}
                    workspace={workspaceName(grant)}
                    agent={agentName(grant)}
                    badged={!!badge(grant)}
                  />
                }
                below={badge(grant)}
              >
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 shrink-0"
                  aria-label={`Revoke ${grant.name}`}
                  onClick={() => setRevoking(grant)}
                >
                  Revoke
                </Button>
              </SettingsRow>
            ))
          )
        ) : state.status === 'loading' ? (
          <p role="status" className="px-4 py-5 text-muted-foreground text-sm">
            Loading connected apps…
          </p>
        ) : (
          <SettingsRow
            label="Could not load connected apps"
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
      {regranting && regrant && (
        <ChangeAgents
          kind="app"
          name={regranting.name}
          grant={regrant}
          agents={agentsIn(regranting.workspaceId)}
          onSave={async (fields) => {
            await api.updateOauthGrant(regranting.id, fields);
          }}
          onSaved={(saved) => {
            const edit = ++edits.current;
            setState((current) =>
              current.status === 'ready'
                ? { ...current, agentGrants: withGrant(current.agentGrants, saved) }
                : current,
            );
            // The server's word replaces the guess: a new agent named here has its id only there.
            void api.oauthGrants(AbortSignal.timeout(10_000)).then(
              ({ grants, agentGrants }) => {
                if (edit !== edits.current) return;
                setState((current) =>
                  current.status === 'ready'
                    ? { status: 'ready', grants, agentGrants: agentGrants ?? [] }
                    : current,
                );
              },
              () => {},
            );
            // The agents' own lists of what acts as them, and any agent the change started.
            mcp?.refresh();
            refreshConnected(regranting.workspaceId);
          }}
          onGone={() => drop(regranting)}
          onClose={() => setRegranting(null)}
        />
      )}
      {revoking && (
        <RevokeApp
          grant={revoking}
          onRevoked={() => drop(revoking)}
          onClose={() => setRevoking(null)}
        />
      )}
    </>
  );
}

/** Names a grant's workspace, null until the list of them has loaded. */
function useWorkspaceName() {
  const settings = useContext(McpSettingsContext);
  const workspaces =
    settings?.state.status === 'ready' ? settings.state.inventory.workspaces : null;
  return ({ workspaceId }: OauthGrant) =>
    workspaces &&
    (workspaces.find(({ id }) => id === workspaceId)?.name ?? 'Workspace access ended');
}

/** Names the agent a grant acts as (THR-201), where the server names agents apart. */
function useAgentName() {
  const settings = useContext(McpSettingsContext);
  const inventory = settings?.state.status === 'ready' ? settings.state.inventory : null;
  return ({ id }: OauthGrant) => (inventory && agentOf(inventory, id)?.name) ?? null;
}

function GrantDetails({
  grant,
  workspace,
  agent,
  badged,
}: {
  grant: OauthGrant;
  workspace: string | null;
  agent: string | null;
  /** Whether a badge under the row says which agents it acts as (THR-237). */
  badged: boolean;
}) {
  const app = [
    grant.clientName,
    oauthClientDomain(grant.clientId) ?? 'unverified',
    workspace,
    !badged && agent && `as ${agent}`,
  ];
  const dates = [`Connected ${day.format(new Date(grant.createdAt))}`];
  if (grant.lastChangeAt) dates.push(`Last change ${when.format(new Date(grant.lastChangeAt))}`);
  else if (grant.lastChangeAt === null) dates.push('No changes yet');
  return (
    // The row keeps its description to one line; these facts need to wrap on a phone.
    <>
      <span className="block whitespace-normal break-words">{app.filter(Boolean).join(' · ')}</span>
      {dates.map((date) => (
        <span key={date} className="block whitespace-normal">
          {date}
        </span>
      ))}
      {grant.expiresAt !== undefined && (
        <span className="block whitespace-normal">
          {grant.expiresAt
            ? `Signed in until ${day.format(new Date(grant.expiresAt))}`
            : 'Sign-in ended. Connect again from the app.'}
        </span>
      )}
    </>
  );
}

function RevokeApp({
  grant,
  onRevoked,
  onClose,
}: {
  grant: OauthGrant;
  onRevoked: () => void;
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
      await api.revokeOauthGrant(grant.id);
      onRevoked();
      onClose();
    } catch {
      setError('Could not revoke access. Try again.');
      setBusy(false);
    }
  }

  return (
    <ManagementSurface open title="Revoke app access" onClose={close} fit>
      <div className="flex flex-col gap-4 px-4 pb-4">
        <p className="break-words text-muted-foreground text-sm">
          “{grant.name}” will lose access on its next request. Its changes and comments stay. To use
          it again, connect it from {grant.clientName}.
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
            {busy ? 'Revoking…' : 'Revoke access'}
          </Button>
        </div>
      </div>
    </ManagementSurface>
  );
}

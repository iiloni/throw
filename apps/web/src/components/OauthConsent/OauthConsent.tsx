import { Link } from '@tanstack/react-router';
import { type OauthConsent as Consent, oauthApprovalSchema } from '@throw/shared';
import {
  BadgeCheck,
  Check,
  ChevronDown,
  CircleAlert,
  Link2Off,
  type LucideIcon,
  Plus,
  ShieldAlert,
} from 'lucide-react';
import { motion } from 'motion/react';
import { type FormEvent, type ReactNode, useEffect, useId, useState } from 'react';
import { AccountAvatar, accountLabel } from '@/components/AccountAvatar/AccountAvatar';
import { useDeviceAccounts } from '@/components/AccountSwitcher/deviceAccounts';
import {
  AgentScopePicker,
  grantFieldsOf,
  grantPickReady,
  initialGrantPick,
} from '@/components/AgentPicker/AgentScopePicker';
import { InstructionPermission } from '@/components/AgentPicker/InstructionPermission';
import { BrandLockup } from '@/components/BrandLockup/BrandLockup';
import { Collapse } from '@/components/Collapse/Collapse';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { arrivedBySwitching, switchAccount } from '@/lib/accounts';
import { ApiError, api } from '@/lib/api';
import { endExpiredSession, getAuthToken, getSignedInUser } from '@/lib/auth';
import {
  CompatibilityError,
  ensureMultiAgentTokensSupport,
  useMultiAgentTokensSupport,
} from '@/lib/compatibility';
import { useEntryMotion } from '@/lib/entryMotion';
import { isLoopbackHost, safeCallback, suggestedName } from '@/lib/oauthConsent';
import { leaveForCallback } from '@/lib/pageLoad';
import { getServerUrl } from '@/lib/serverUrl';
import { cn } from '@/lib/utils';

type State =
  | { status: 'loading' | 'gone' | 'signed-out' | 'error' | 'unsafe' }
  | { status: 'ready'; consent: Consent }
  | { status: 'done'; approved: boolean; host: string; callbackUrl: string };

const returnPath = (requestId: string) => `/oauth/consent?requestId=${requestId}`;

/** The state a failed request leaves the page in. A 404 covers expired, used and foreign ones. */
function failure(error: unknown): State {
  if (error instanceof ApiError) {
    if (error.status === 404) return { status: 'gone' };
    if (error.status === 401) return { status: 'signed-out' };
  }
  return { status: 'error' };
}

/** Asks an account whether an MCP client may reach one of its workspaces (ADR 0014). */
export function OauthConsent({ requestId }: { requestId: string | undefined }) {
  const [state, setState] = useState<State>({ status: requestId ? 'loading' : 'gone' });

  useEffect(() => {
    if (!requestId || state.status !== 'loading') return;
    // Without this page's token the request would answer for the session cookie's account.
    if (!getAuthToken()) {
      setState({ status: 'signed-out' });
      return;
    }
    const abort = new AbortController();
    const timeout = window.setTimeout(() => abort.abort(), 20_000);
    let left = false;
    void api
      .oauthRequest(requestId, abort.signal)
      .then(
        (consent) => {
          if (!left) setState({ status: 'ready', consent });
        },
        (error: unknown) => {
          if (!left) setState(failure(error));
        },
      )
      .finally(() => window.clearTimeout(timeout));
    return () => {
      left = true;
      window.clearTimeout(timeout);
      abort.abort();
    };
  }, [requestId, state.status]);

  // The account is on the page already. Left set, it would be announced on a later visit.
  useEffect(() => {
    arrivedBySwitching();
  }, []);

  function leave(callbackUrl: string, host: string, approved: boolean) {
    const target = safeCallback(callbackUrl);
    if (!target) {
      setState({ status: 'unsafe' });
      return;
    }
    setState({ status: 'done', approved, host, callbackUrl: target });
    // Replaces this page: going back from the app should not return to a spent request.
    leaveForCallback(target);
  }

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center px-4 pt-[calc(var(--safe-top)+1.5rem)] pb-[calc(max(var(--safe-bottom),var(--keyboard))+1.5rem)]">
      <div className="flex w-full max-w-md flex-col gap-6">
        <div className="flex justify-center">
          <BrandLockup orientation="horizontal" iconSize={40} />
        </div>
        {state.status === 'loading' ? (
          <p role="status" className="py-16 text-center text-muted-foreground text-sm">
            Loading the request…
          </p>
        ) : state.status === 'ready' && requestId ? (
          <ConsentForm
            requestId={requestId}
            consent={state.consent}
            onDecided={leave}
            onChange={(consent) => setState({ status: 'ready', consent })}
            onFailed={setState}
          />
        ) : state.status === 'done' ? (
          <Notice
            icon={state.approved ? Check : Link2Off}
            title={state.approved ? 'Access approved' : 'Access denied'}
            action={
              <Button asChild variant="secondary" className="h-11 rounded-xl px-6">
                <a href={state.callbackUrl} rel="noreferrer">
                  Continue
                </a>
              </Button>
            }
          >
            <span className="break-all">
              {isLoopbackHost(state.host)
                ? 'Returning to the app on this device. You can close this page.'
                : `Returning to ${state.host}. You can close this page.`}
            </span>
          </Notice>
        ) : state.status === 'signed-out' ? (
          <Notice
            icon={CircleAlert}
            title="Your session has ended"
            action={
              <Button className="h-11 rounded-xl px-6" onClick={endExpiredSession}>
                Sign in
              </Button>
            }
          >
            Sign in again to decide this request.
          </Notice>
        ) : state.status === 'error' ? (
          <Notice
            icon={CircleAlert}
            title="Could not load the request"
            action={
              <Button
                className="h-11 rounded-xl px-6"
                onClick={() => setState({ status: 'loading' })}
              >
                Try again
              </Button>
            }
          >
            Check your connection to the Throw server.
          </Notice>
        ) : (
          <Notice
            icon={Link2Off}
            title={
              state.status === 'unsafe'
                ? 'Could not return to the app'
                : 'This request is not valid'
            }
            action={
              <Button asChild variant="secondary" className="h-11 rounded-xl px-6">
                <Link to="/">Open Throw</Link>
              </Button>
            }
          >
            {state.status === 'unsafe'
              ? 'The app gave an address that Throw will not open.'
              : 'It expired, was already used, or was started in another browser. Start connecting again from the app.'}
          </Notice>
        )}
      </div>
    </main>
  );
}

function Notice({
  icon: Icon,
  title,
  action,
  children,
}: {
  icon: LucideIcon;
  title: string;
  action: ReactNode;
  children: ReactNode;
}) {
  const entry = useEntryMotion(`oauth-notice:${title}`);
  return (
    <motion.div
      role="status"
      style={entry}
      className="flex flex-col items-center gap-3 py-8 text-center"
    >
      <span className="flex size-16 items-center justify-center rounded-3xl bg-foreground/[0.06] text-muted-foreground">
        <Icon className="size-7" aria-hidden />
      </span>
      <h1 className="font-display font-semibold text-xl tracking-[-0.01em]">{title}</h1>
      <p className="max-w-xs text-balance text-muted-foreground text-sm">{children}</p>
      <div className="pt-3">{action}</div>
    </motion.div>
  );
}

function ConsentForm({
  requestId,
  consent,
  onDecided,
  onChange,
  onFailed,
}: {
  requestId: string;
  consent: Consent;
  onDecided: (callbackUrl: string, host: string, approved: boolean) => void;
  onChange: (consent: Consent) => void;
  onFailed: (state: State) => void;
}) {
  const { clientName, clientDomain, redirectHost, scope, workspaces, agents } = consent;
  // One workspace is the only answer; among several the choice is theirs to make.
  const [workspaceId, setWorkspaceId] = useState(
    workspaces.length === 1 ? workspaces[0]!.id : null,
  );
  const [name, setName] = useState(() => suggestedName(clientName));
  const [grantPick, setGrantPick] = useState(initialGrantPick);
  // Offered by a server that names agents apart from their connections (THR-201).
  const workspaceAgents = workspaceId
    ? agents?.filter((agent) => agent.workspaceId === workspaceId)
    : undefined;
  // Shared among agents where the server takes it (THR-237) and there are agents to share.
  const multi = useMultiAgentTokensSupport();
  const sharing = multi && !!workspaceAgents?.length;
  const ready = !sharing || grantPickReady(grantPick);
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [error, setError] = useState('');
  const nameId = useId();
  const nameHintId = useId();
  const entry = useEntryMotion('oauth-consent');
  const local = isLoopbackHost(redirectHost);

  async function decide(decision: 'approve' | 'deny') {
    if (busy) return;
    const body = oauthApprovalSchema.safeParse({
      workspaceId,
      name,
      ...(workspaceAgents ? grantFieldsOf(grantPick, name, sharing) : {}),
    });
    if (decision === 'approve' && !body.success) {
      setError(
        !workspaceId
          ? 'Choose a workspace to share.'
          : ready
            ? 'Enter a name without special characters.'
            : 'Choose the agents it may act as.',
      );
      return;
    }
    if (!getAuthToken()) {
      onFailed({ status: 'signed-out' });
      return;
    }
    setBusy(decision);
    setError('');
    if (decision === 'approve' && sharing) {
      // Asked afresh: a page opened before the server changed could send fields it refuses.
      try {
        await ensureMultiAgentTokensSupport(true);
      } catch (failure) {
        setBusy(null);
        setError(
          failure instanceof CompatibilityError && failure.issue === 'server-too-old'
            ? 'Sharing among agents needs a newer Throw server.'
            : 'Could not reach Throw. Check your connection and try again.',
        );
        return;
      }
    }
    try {
      const { callbackUrl } =
        decision === 'approve' && body.success
          ? await api.approveOauthRequest(requestId, body.data)
          : await api.denyOauthRequest(requestId);
      onDecided(callbackUrl, redirectHost, decision === 'approve');
    } catch (failed) {
      await recover(failed, decision);
    }
  }

  async function recover(failed: unknown, decision: 'approve' | 'deny') {
    const state = failure(failed);
    if (state.status === 'signed-out') return onFailed(state);
    if (decision === 'approve' && failed instanceof ApiError && failed.status === 422) {
      // The chosen agent went (merged or deleted elsewhere); the request is still open.
      try {
        onChange(await api.oauthRequest(requestId));
      } catch (missing) {
        return onFailed(failure(missing));
      }
      setGrantPick(initialGrantPick());
      setError('That agent is no longer available. Choose another.');
      setBusy(null);
      return;
    }
    if (decision === 'approve' && state.status === 'gone') {
      // The same answer means the workspace went away, which leaves the request open.
      try {
        const current = await api.oauthRequest(requestId);
        onChange(current);
        if (!current.workspaces.some(({ id }) => id === workspaceId)) setWorkspaceId(null);
        setError('You can no longer share that workspace. Choose another.');
      } catch (missing) {
        return onFailed(failure(missing));
      }
    } else if (state.status === 'gone') {
      return onFailed(state);
    } else {
      setError('Could not save your decision. Try again.');
    }
    setBusy(null);
  }

  return (
    <motion.form
      style={entry}
      aria-label={`Connect ${clientName}`}
      className="flex flex-col gap-6"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void decide('approve');
      }}
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <h1 className="max-w-full break-words font-bold font-display text-2xl tracking-[-0.01em]">
          Connect {clientName}
        </h1>
        {clientDomain ? (
          <p className="flex max-w-full items-center gap-1.5 text-muted-foreground text-sm">
            <BadgeCheck className="size-4 shrink-0 text-brand" aria-hidden />
            <span className="min-w-0 break-all">
              Identified by <strong className="font-medium text-foreground">{clientDomain}</strong>
            </span>
          </p>
        ) : (
          <p className="flex max-w-full items-start gap-1.5 text-muted-foreground text-sm">
            <ShieldAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            <span className="min-w-0 text-balance">
              This app chose its own name. Only approve a request you started.
            </span>
          </p>
        )}
      </div>

      <Accounts requestId={requestId} disabled={busy !== null} />

      {workspaces.length > 0 ? (
        <>
          <fieldset disabled={busy !== null} className="flex flex-col gap-2">
            <legend className="mb-2 px-4 font-medium text-muted-foreground text-sm">
              Workspace to share
            </legend>
            {workspaces.map((workspace) => (
              <label
                key={workspace.id}
                className="relative flex min-h-12 cursor-pointer select-none items-center gap-3 rounded-2xl border-2 border-transparent bg-foreground/[0.05] px-3.5 py-2.5 transition-colors duration-200 hover:bg-foreground/[0.07] has-[:disabled]:cursor-default has-[:checked]:border-brand has-[:checked]:bg-foreground/[0.08] has-[:disabled]:opacity-60 has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring/60"
              >
                <input
                  type="radio"
                  name="workspace"
                  value={workspace.id}
                  checked={workspaceId === workspace.id}
                  onChange={() => {
                    setWorkspaceId(workspace.id);
                    setGrantPick(initialGrantPick());
                    setError('');
                  }}
                  className="absolute inset-0 cursor-pointer appearance-none rounded-[inherit] opacity-0"
                />
                <span className="min-w-0 flex-1 break-words font-medium">{workspace.name}</span>
                {workspaceId === workspace.id && (
                  <Check className="size-5 shrink-0 text-brand" aria-hidden />
                )}
              </label>
            ))}
          </fieldset>

          <div className="flex flex-col gap-2">
            <label htmlFor={nameId} className="px-4 font-medium text-muted-foreground text-sm">
              Connection name
            </label>
            <Input
              id={nameId}
              aria-describedby={nameHintId}
              value={name}
              onChange={(event) => setName(event.target.value)}
              autoComplete="off"
              maxLength={80}
              required
              disabled={busy !== null}
              className="h-12 rounded-2xl px-4"
            />
            <p id={nameHintId} className="break-words px-4 text-muted-foreground text-xs">
              {agents
                ? 'The device or app it runs on. History and comments show its work as yours, through its agent.'
                : `History and comments show its work as yours, via ${name.trim() || 'this name'}.`}
            </p>
          </div>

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
              disabled={busy !== null}
              labelClassName="px-4 text-muted-foreground"
              fieldClassName="h-12 rounded-2xl px-4"
            />
          )}

          <section aria-label="What it can do" className="flex flex-col gap-2">
            <h2 className="px-4 font-medium text-muted-foreground text-sm">What it can do</h2>
            <div className="flex flex-col gap-2 rounded-2xl bg-foreground/[0.05] px-4 py-3 text-sm">
              <p>
                Read that workspace, and change its tasks, comments, projects, statuses, tags and
                GitHub links and releases. <InstructionPermission />
              </p>
              <p className="text-muted-foreground">
                It cannot reach your other workspaces or account. You can revoke it in Settings.
              </p>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 border-foreground/[0.06] border-t pt-2 text-muted-foreground text-xs">
                <dt>Scope</dt>
                <dd className="font-mono">{scope}</dd>
                <dt>Server</dt>
                <dd className="break-all font-mono">{getServerUrl()}/api/mcp</dd>
                <dt>Returns to</dt>
                <dd className="break-all font-mono">{redirectHost}</dd>
              </dl>
              {local && (
                <p className="text-muted-foreground text-xs">
                  That address is an app running on this device.
                </p>
              )}
            </div>
          </section>
        </>
      ) : (
        <p className="rounded-2xl bg-foreground/[0.05] px-4 py-4 text-sm">
          This account has no workspace to share. Use another account, or deny the request.
        </p>
      )}

      {error && (
        <p role="alert" className="px-4 text-destructive text-sm">
          {error}
        </p>
      )}

      <div className="flex gap-3">
        <Button
          type="button"
          variant="secondary"
          className="h-12 flex-1 rounded-2xl text-base"
          disabled={busy !== null}
          onClick={() => void decide('deny')}
        >
          {busy === 'deny' ? 'Denying…' : 'Deny'}
        </Button>
        {workspaces.length > 0 && (
          <Button
            type="submit"
            className="h-12 flex-1 rounded-2xl text-base"
            disabled={busy !== null || !workspaceId || !name.trim() || !ready}
          >
            {busy === 'approve' ? 'Approving…' : 'Approve'}
          </Button>
        )}
      </div>
    </motion.form>
  );
}

/** Whose workspaces these are, with the device's other accounts to answer as (ADR 0016). */
function Accounts({ requestId, disabled }: { requestId: string; disabled: boolean }) {
  const { accounts, current } = useDeviceAccounts();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const shown = current?.user ?? getSignedInUser();
  if (!shown) return null;
  const others = accounts.filter(({ user }) => user.id !== shown.id);
  const row =
    'flex min-h-12 w-full items-center gap-3 rounded-2xl px-4 py-2 text-left text-sm outline-none transition-colors hover:bg-foreground/[0.06] focus-visible:ring-2 focus-visible:ring-ring active:bg-foreground/[0.06]';

  return (
    <div className="flex flex-col rounded-2xl bg-foreground/[0.05]">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={`Signed in as ${shown.email}. Use another account`}
        disabled={disabled}
        className={cn(row, 'min-h-14 disabled:opacity-60')}
        onClick={() => setOpen(!open)}
      >
        <AccountAvatar {...shown} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{accountLabel({ user: shown })}</span>
          {shown.name && (
            <span className="block truncate text-muted-foreground">{shown.email}</span>
          )}
        </span>
        <ChevronDown
          aria-hidden
          className={cn(
            'size-5 shrink-0 text-muted-foreground transition-transform duration-200 ease-[var(--ease-emphasized)] motion-reduce:transition-none',
            open && 'rotate-180',
          )}
        />
      </button>
      <Collapse open={open && !disabled}>
        <ul id={listId} aria-label="Other accounts" className="flex flex-col">
          {others.map((account) => (
            <li key={account.user.id}>
              <button
                type="button"
                className={row}
                onClick={() => switchAccount(account.user.id, returnPath(requestId))}
              >
                <AccountAvatar {...account.user} />
                <span className="min-w-0 flex-1 truncate">{account.user.email}</span>
              </button>
            </li>
          ))}
          <li>
            <Link to="/login" search={{ redirect: returnPath(requestId) }} className={row}>
              <span className="flex size-8 items-center justify-center rounded-full bg-foreground/[0.06]">
                <Plus aria-hidden className="size-4" />
              </span>
              Sign in to another account
            </Link>
          </li>
        </ul>
      </Collapse>
    </div>
  );
}

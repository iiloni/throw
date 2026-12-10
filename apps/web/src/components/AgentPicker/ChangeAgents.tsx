import type { AgentGrant, AgentOption } from '@throw/shared';
import { type FormEvent, useState } from 'react';
import { ManagementSurface } from '@/components/ManagementSurface/ManagementSurface';
import { Button } from '@/components/ui/button';
import { ApiError } from '@/lib/api';
import { CompatibilityError, ensureMultiAgentTokensSupport } from '@/lib/compatibility';
import {
  AgentScopePicker,
  type GrantFields,
  grantFieldsOf,
  grantOfFields,
  grantPickOf,
  grantPickReady,
} from './AgentScopePicker';

const sameGrant = (a: AgentGrant, b: AgentGrant) =>
  a.agentScope === b.agentScope &&
  a.agentId === b.agentId &&
  [...a.allowedAgentIds].sort().join() === [...b.allowedAgentIds].sort().join();

/**
 * Changes which agents a token or app acts as (THR-237), from its next call, without revoking
 * it: one agent, some of them or all, and a shared one's default.
 */
export function ChangeAgents({
  kind,
  name,
  grant,
  agents,
  onSave,
  onSaved,
  onGone,
  onClose,
}: {
  kind: 'token' | 'app';
  /** The token's or app's name. */
  name: string;
  grant: AgentGrant;
  /** The person's agents in its workspace. */
  agents: readonly AgentOption[];
  /** Sends the change; rejects as the request does. */
  onSave: (fields: GrantFields) => Promise<void>;
  onSaved: (grant: AgentGrant) => void;
  /** It was revoked elsewhere, so the list drops it. */
  onGone: () => void;
  onClose: () => void;
}) {
  const [pick, setPick] = useState(() => grantPickOf(grant));
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState('');
  const close = () => {
    if (!busy) onClose();
  };
  const noun = kind === 'app' ? 'app' : 'token';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || gone || !grantPickReady(pick)) return;
    const fields = grantFieldsOf(pick, name, true);
    const saved = grantOfFields(grant.tokenId, fields);
    // A new agent's name is a change; otherwise the grant is compared as the server keeps it.
    const unchanged = !(fields.agent && 'name' in fields.agent) && sameGrant(saved, grant);
    if (unchanged) {
      onClose();
      return;
    }
    setBusy(true);
    setError('');
    try {
      // Asked afresh: a form opened before the server changed could send fields it refuses.
      await ensureMultiAgentTokensSupport(true);
      await onSave(fields);
      onSaved(saved);
      onClose();
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 404) {
        setGone(true);
        onGone();
        setError(`This ${noun} has been revoked.`);
      } else if (failure instanceof ApiError && failure.status === 422) {
        setError('One of those agents is no longer available. Choose again.');
      } else if (failure instanceof CompatibilityError && failure.issue === 'server-too-old') {
        setError('Sharing among agents needs a newer Throw server.');
      } else {
        setError('Could not save its agents. Check your connection and try again.');
      }
      setBusy(false);
    }
  }

  return (
    <ManagementSurface open title={`Agents for ${name}`} onClose={close}>
      <form onSubmit={submit} className="flex flex-col gap-5 px-4 pb-4">
        <AgentScopePicker
          agents={agents}
          tokenName={name}
          value={pick}
          onChange={(next) => {
            setPick(next);
            setError('');
          }}
          multi
          disabled={busy || gone}
        />
        <p className="break-words text-muted-foreground text-sm">
          It keeps its access and applies this from its next request. What it already wrote keeps
          the agent it was written as.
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
          <Button type="submit" disabled={busy || gone || !grantPickReady(pick)}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </ManagementSurface>
  );
}

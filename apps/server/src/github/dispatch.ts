import type { Transaction } from '../db/client';
import { handleItem, handlePush } from './linkEvents';
import { handleSignal } from './linkSignals';
import { handleRelease } from './releaseEvents';

/**
 * A verified delivery for a connection's repository, as handlers receive it: once for each
 * project that follows the repository.
 */
export type GithubEvent = {
  connection: { id: string; workspaceId: string; projectId: string; repository: string };
  /** `X-GitHub-Event`, such as `pull_request`. */
  event: string;
  /** `X-GitHub-Delivery`: the same on GitHub's redeliveries, which are not handled twice. */
  deliveryId: string;
  /** The parsed body. Handlers validate the parts they read with Zod. */
  payload: Record<string, unknown>;
};

export type GithubHandled = { status: 'ok' } | { status: 'ignored'; reason: string };

/**
 * Handles one event inside the transaction that records the delivery, so a write it makes and
 * the delivery's deduplication commit or roll back together. A handler that throws fails the
 * delivery (500) and leaves it unrecorded, so GitHub's redelivery tries again.
 */
export type GithubEventHandler = (tx: Transaction, event: GithubEvent) => Promise<GithubHandled>;

export type GithubHandlers = Readonly<Partial<Record<string, GithubEventHandler>>>;

/**
 * What Throw does with each GitHub event (ADR 0017). The integration's later parts add theirs
 * here: pull requests and branches, issues, releases.
 */
export const githubHandlers: GithubHandlers = {
  release: handleRelease,
  push: (tx, event) =>
    typeof event.payload.ref === 'string' && event.payload.ref.startsWith('refs/tags/')
      ? handleRelease(tx, event)
      : handlePush(tx, event),
  pull_request: handleItem,
  issues: handleItem,
  pull_request_review: handleSignal,
  check_run: handleSignal,
  check_suite: handleSignal,
  workflow_run: handleSignal,
  // GitHub's test when a webhook is made or pinged from its settings. Recording it is enough.
  ping: async () => ({ status: 'ok' }),
};

/** A verified delivery and the active projects that follow its repository. */
export type GithubDelivery = Omit<GithubEvent, 'connection'> & {
  connection: Omit<GithubEvent['connection'], 'projectId'> & { projectIds: readonly string[] };
};

/**
 * Hands the delivery to its event's handler once for each project, in project id order, so
 * deliveries and the writes they make in several projects take their locks in one order. It
 * is `ok` when any project used it; otherwise ignored, with each distinct reason.
 */
export async function dispatchGithubEvent(
  tx: Transaction,
  { connection: { projectIds, ...connection }, ...delivery }: GithubDelivery,
  handlers: GithubHandlers = githubHandlers,
): Promise<GithubHandled> {
  const handler = Object.hasOwn(handlers, delivery.event) ? handlers[delivery.event] : undefined;
  if (!handler) return { status: 'ignored', reason: `Throw does not use ${delivery.event} events` };
  const reasons = new Set<string>();
  let used = false;
  for (const projectId of [...new Set(projectIds)].sort()) {
    const handled = await handler(tx, { ...delivery, connection: { ...connection, projectId } });
    if (handled.status === 'ok') used = true;
    else reasons.add(handled.reason);
  }
  if (used) return { status: 'ok' };
  return {
    status: 'ignored',
    reason: [...reasons].join(' ') || 'No project follows this repository.',
  };
}

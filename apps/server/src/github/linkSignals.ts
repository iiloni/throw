import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Transaction } from '../db/client';
import { githubDeliveries, taskGithubLinks as links } from '../db/schema';
import type { GithubEventHandler } from './dispatch';
import type { LinkRow } from './linkData';

const review = z.object({
  id: z.int().positive(),
  user: z.object({ id: z.int().positive() }),
  state: z.string(),
});
const pullRequests = z.array(z.object({ number: z.int() })).optional();
const run = z.object({
  id: z.int().positive(),
  head_sha: z.string(),
  check_suite: z.object({ id: z.int().positive() }).optional(),
  name: z.string().optional(),
  status: z.string(),
  conclusion: z.string().nullable(),
  completed_at: z.iso.datetime().nullish(),
  started_at: z.iso.datetime().nullish(),
  updated_at: z.iso.datetime().nullish(),
  pull_requests: pullRequests,
});
const workflow = z.object({
  workflow_id: z.int().positive(),
  run_number: z.int().positive(),
  check_suite_id: z.int().positive(),
  head_sha: z.string(),
  pull_requests: pullRequests,
});
type StoredRuns = NonNullable<LinkRow['runs']>;
type Run = StoredRuns[string] & { abandoned?: true };
type Runs = Record<string, Run>;
export function summarize(runs: Runs): NonNullable<LinkRow['checksSummary']> {
  const states = Object.values(runs).map((r) => r.state);
  const count = (value: (typeof states)[number]) => states.filter((s) => s === value).length;
  const passed = count('passing'),
    failed = count('failing'),
    pending = count('pending');
  return {
    passed,
    failed,
    pending,
    state: failed ? 'failing' : pending ? 'pending' : passed ? 'passing' : 'neutral',
  };
}

function summarizeChecks(runs: Runs) {
  const covered = new Set<string>();
  const suitesWithChecks = new Set<string>();
  const workflows: { suite: string; workflow: string; number: number }[] = [];
  for (const [key, run] of Object.entries(runs)) {
    const [kind, suite, workflow] = key.split('/');
    if (!suite) continue;
    if (kind === 'run') covered.add(suite);
    if (kind === 'run' || kind === 'suite') suitesWithChecks.add(suite);
    if (kind === 'workflow' && workflow && run.id !== undefined)
      workflows.push({ suite, workflow, number: run.id });
  }
  // Actions shares one App ID across workflows. A workflow_run receipt ties a suite to
  // its workflow, so a newer run of that workflow can replace the entire earlier suite.
  const latest = new Map<string, number>();
  for (const { suite, workflow, number } of workflows) {
    if (suitesWithChecks.has(suite))
      latest.set(workflow, Math.max(latest.get(workflow) ?? 0, number));
  }
  const superseded = new Set(
    workflows
      .filter(({ workflow, number }) => number < (latest.get(workflow) ?? 0))
      .map(({ suite }) => suite),
  );
  const actual = Object.fromEntries(
    Object.entries(runs).filter(([key, run]) => {
      const [kind, suite] = key.split('/');
      if (!suite) return true;
      if (kind === 'workflow' || superseded.has(suite)) return false;
      // Runs supply the counts when seen. Otherwise the suite is the fallback.
      if (kind === 'suite' && covered.has(suite)) return false;
      return run.state !== 'pending' || !runs[`suite/${suite}`]?.abandoned;
    }),
  );
  return summarize(actual);
}

const signalSchema = z.object({
  event: z.string(),
  review: review.optional(),
  check: run.optional(),
  workflow: workflow.optional(),
});
type Signal = z.infer<typeof signalSchema>;
type SignalFields = Partial<Pick<LinkRow, 'runs' | 'checksSummary' | 'reviews' | 'reviewDecision'>>;
const reviewKey = (repo: string, n: number) => JSON.stringify([repo, 'pr', n]);
const checkKey = (repo: string, sha: string) => JSON.stringify([repo, 'head', sha]);
// Break timestamp ties consistently, including a completed check with no timestamps.
function stateOrder(run: Run) {
  return run.abandoned ? 4 : { pending: 0, neutral: 1, passing: 2, failing: 3 }[run.state];
}

function applySignal(row: SignalFields, signal: Signal): SignalFields {
  const { review: r, check, workflow, event } = signal;
  if (r) {
    const state = r.state.toLowerCase();
    if (!['approved', 'changes_requested', 'dismissed'].includes(state)) return {};
    const reviews = { ...row.reviews };
    const prior = reviews[String(r.user.id)];
    if (prior && (prior.id > r.id || (prior.id === r.id && prior.state === 'pending'))) return {};
    reviews[String(r.user.id)] = {
      id: r.id,
      state:
        state === 'approved'
          ? 'approved'
          : state === 'changes_requested'
            ? 'changes_requested'
            : 'pending',
    };
    const states = Object.values(reviews).map((v) => v.state);
    const reviewDecision = states.includes('changes_requested')
      ? 'changes_requested'
      : states.includes('approved')
        ? 'approved'
        : 'pending';
    return { reviews, reviewDecision };
  }
  const runs: Runs = { ...row.runs };
  if (workflow) {
    const key = `workflow/${workflow.check_suite_id}/${workflow.workflow_id}`;
    if (runs[key]) return {};
    runs[key] = { id: workflow.run_number, at: '', state: 'neutral' };
  } else if (check) {
    const suiteId = event === 'check_suite' ? check.id : check.check_suite?.id;
    const key =
      event === 'check_suite'
        ? `suite/${suiteId}`
        : `run/${suiteId ?? 'unknown'}/${check.name ?? check.id}`;
    const prior = runs[key];
    const at = check.completed_at ?? check.updated_at ?? check.started_at ?? '';
    const abandoned =
      check.status === 'completed' && ['cancelled', 'stale'].includes(check.conclusion ?? '');
    const state =
      check.status !== 'completed'
        ? 'pending'
        : check.conclusion === 'success'
          ? 'passing'
          : abandoned || ['skipped', 'neutral'].includes(check.conclusion ?? '')
            ? 'neutral'
            : 'failing';
    const next: Run = { id: check.id, at, state, ...(abandoned && { abandoned: true }) };
    if (
      prior?.id &&
      (prior.id > check.id ||
        (prior.id === check.id &&
          (prior.at > at || (prior.at === at && stateOrder(prior) >= stateOrder(next)))))
    )
      return {};
    runs[key] = next;
  } else {
    return {};
  }
  return { runs, checksSummary: summarizeChecks(runs) };
}

export async function reconcileSignals(
  tx: Transaction,
  connectionId: string,
  repo: string,
  number: number,
  head: string | null,
  base: SignalFields,
): Promise<SignalFields> {
  const keys = [reviewKey(repo, number)];
  if (head) keys.push(checkKey(repo, head));
  const receipts = await tx
    .select({ signal: githubDeliveries.signal })
    .from(githubDeliveries)
    .where(
      and(
        eq(githubDeliveries.connectionId, connectionId),
        inArray(githubDeliveries.signalKey, keys),
      ),
    )
    .orderBy(githubDeliveries.receivedAt, githubDeliveries.deliveryId);
  const result: SignalFields = {
    reviews: base.reviews,
    reviewDecision: base.reviewDecision,
    runs: base.runs,
    checksSummary: base.checksSummary,
  };
  for (const receipt of receipts) {
    const signal = signalSchema.parse(receipt.signal);
    const targets = (signal.check ?? signal.workflow)?.pull_requests;
    if (!targets?.length || targets.some((p) => p.number === number))
      Object.assign(result, applySignal(result, signal));
  }
  return result;
}
export const handleSignal: GithubEventHandler = async (
  tx,
  { connection, deliveryId, event, payload },
) => {
  const reviewing = event === 'pull_request_review';
  const r = reviewing ? review.safeParse(payload.review).data : null;
  const target = reviewing
    ? z.object({ number: z.int().positive() }).safeParse(payload.pull_request).data
    : null;
  const checking = event === 'check_run' || event === 'check_suite';
  const check = checking ? run.safeParse(payload[event]).data : undefined;
  const actionsRun =
    event === 'workflow_run' ? workflow.safeParse(payload.workflow_run).data : undefined;
  const head = check ?? actionsRun;
  if (reviewing ? !r || !target : !head)
    return { status: 'ignored', reason: 'Missing GitHub signal metadata' };
  const repo = connection.repository.toLowerCase();
  const signal = { event, review: r ?? undefined, check, workflow: actionsRun };
  // Stored once on the connection's receipt, however many projects follow the repository.
  await tx
    .update(githubDeliveries)
    .set({
      signalKey: target ? reviewKey(repo, target.number) : checkKey(repo, head!.head_sha),
      signal,
    })
    .where(
      and(
        eq(githubDeliveries.connectionId, connection.id),
        eq(githubDeliveries.deliveryId, deliveryId),
        isNull(githubDeliveries.signalKey),
      ),
    );
  const rows = await tx
    .select()
    .from(links)
    .where(
      and(
        eq(links.projectId, connection.projectId),
        eq(links.repo, connection.repository.toLowerCase()),
        eq(links.kind, 'pr'),
        target ? eq(links.number, target.number) : eq(links.headSha, head!.head_sha),
        head?.pull_requests?.length
          ? inArray(
              links.number,
              head.pull_requests.map((p) => p.number),
            )
          : undefined,
      ),
    )
    .for('update');

  for (const row of rows) {
    const patch = applySignal(row, signal);
    if (Object.keys(patch).length) await tx.update(links).set(patch).where(eq(links.id, row.id));
  }
  return { status: 'ok' };
};

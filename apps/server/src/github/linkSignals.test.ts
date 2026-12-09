import { describe, expect, it } from 'vitest';
import type { Transaction } from '../db/client';
import { dispatchGithubEvent } from './dispatch';
import { reconcileSignals } from './linkSignals';

const connection = {
  id: 'connection',
  projectId: 'project',
  workspaceId: 'workspace',
  repository: 'octo-org/website',
};
const head = 'abc123';
const number = 42;
const targets = [{ number }];
type Fields = Awaited<ReturnType<typeof reconcileSignals>>;
type Delivery = { event: string; payload: Record<string, unknown> };

const job = (
  suite: number,
  id: number,
  name: string,
  conclusion: string | null,
  app = 15368,
): Delivery => ({
  event: 'check_run',
  payload: {
    check_run: {
      id,
      name,
      app: { id: app },
      head_sha: head,
      check_suite: { id: suite, app: { id: app }, status: 'queued', conclusion: null },
      pull_requests: targets,
      status: conclusion ? 'completed' : 'queued',
      conclusion,
    },
  },
});

const suite = (id: number, conclusion: string): Delivery => ({
  event: 'check_suite',
  payload: {
    check_suite: { id, app: { id: 15368 }, head_sha: head, status: 'completed', conclusion },
  },
});

const workflow = (suite: number, workflowId: number, runNumber: number): Delivery => ({
  event: 'workflow_run',
  payload: {
    workflow_run: {
      check_suite_id: suite,
      workflow_id: workflowId,
      run_number: runNumber,
      head_sha: head,
      pull_requests: targets,
    },
  },
});

async function deliver(deliveries: Delivery[], base: Fields = {}) {
  const row = { id: 'link', ...base };
  const receipts: { signal: unknown }[] = [];
  const tx = {
    select: (selection?: unknown) => ({
      from: () => ({
        where: () => (selection ? { orderBy: async () => receipts } : { for: async () => [row] }),
      }),
    }),
    update: () => ({
      set: (fields: Fields & { signal?: unknown }) => ({
        where: async () => {
          if (fields.signal) receipts.push({ signal: fields.signal });
          else Object.assign(row, fields);
        },
      }),
    }),
  } as unknown as Transaction;
  for (const [index, delivery] of deliveries.entries()) {
    expect(
      await dispatchGithubEvent(tx, {
        connection: { ...connection, projectIds: [connection.projectId] },
        deliveryId: String(index),
        ...delivery,
      }),
    ).toEqual({ status: 'ok' });
  }
  const replay = await reconcileSignals(
    tx,
    connection.id,
    connection.repository,
    number,
    head,
    base,
  );
  expect(replay.checksSummary).toEqual(row.checksSummary);
  expect(replay.runs).toEqual(row.runs);
  return replay;
}

const first = [
  workflow(10, 17, 100),
  job(10, 101, 'validation', 'failure'),
  job(10, 102, `e2e desktop (\${{ matrix.shard }}/2)`, 'cancelled'),
  job(10, 103, 'build', 'success'),
  job(10, 104, 'publish', null),
  suite(10, 'cancelled'),
];
const replacement = [
  workflow(20, 17, 101),
  job(20, 201, 'validation', 'success'),
  job(20, 202, 'e2e desktop (1/2)', 'success'),
  job(20, 203, 'e2e desktop (2/2)', 'success'),
  job(20, 204, 'build', 'success'),
  suite(20, 'success'),
];

describe('GitHub check signals', () => {
  it('drops every job in a superseded suite, even when the old suite reports last', async () => {
    const events = [...first, ...replacement];
    const forward = await deliver(events);
    expect(forward.checksSummary).toEqual({ state: 'passing', passed: 4, failed: 0, pending: 0 });
    expect(await deliver(events.toReversed())).toEqual(forward);
  });

  it('aggregates distinct workflows and apps even when their job names match', async () => {
    const result = await deliver([
      ...first,
      ...replacement,
      workflow(25, 18, 102),
      job(25, 251, 'validation', 'failure'),
      job(25, 252, 'build', null),
      job(30, 301, 'validation', 'failure', 99),
    ]);
    expect(result.checksSummary).toEqual({ state: 'failing', passed: 4, failed: 2, pending: 1 });
  });

  it('keeps completed results for a cancelled suite until a replacement has checks', async () => {
    const result = await deliver([...first, workflow(20, 17, 101)]);
    expect(result.checksSummary).toEqual({ state: 'failing', passed: 1, failed: 1, pending: 0 });
  });

  it('treats cancelled and stale jobs and suites as neutral without workflow metadata', async () => {
    const result = await deliver([
      job(30, 301, 'build', 'cancelled'),
      job(30, 302, 'lint', 'stale'),
      suite(31, 'cancelled'),
      suite(32, 'stale'),
    ]);
    expect(result.checksSummary).toEqual({ state: 'neutral', passed: 0, failed: 0, pending: 0 });
  });

  it('preserves checks from another suite when workflow identity is missing', async () => {
    const result = await deliver([...first.slice(1), ...replacement.slice(1)]);
    expect(result.checksSummary).toEqual({ state: 'failing', passed: 5, failed: 1, pending: 0 });
  });

  it('keeps the newest job ID and prefers completion to a queued report at the same time', async () => {
    const events = [
      job(10, 101, 'build', 'failure'),
      job(10, 102, 'build', null),
      job(10, 102, 'build', 'success'),
    ];
    const forward = await deliver(events);
    expect(forward.checksSummary).toEqual({ state: 'passing', passed: 1, failed: 0, pending: 0 });
    expect(await deliver(events.toReversed())).toEqual(forward);
  });

  it('reads legacy records and lets jobs replace their suite fallback', async () => {
    const result = await deliver([job(20, 201, 'build', 'success')], {
      runs: {
        'run/10/review': { state: 'failing', at: '' },
        'suite/20': { id: 20, state: 'pending', at: '' },
      },
    });
    expect(result.checksSummary).toEqual({ state: 'failing', passed: 1, failed: 1, pending: 0 });
  });
});

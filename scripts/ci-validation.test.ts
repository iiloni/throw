import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { hasSchedule } from './change-scope.ts';

const passing = {
  EVENT_NAME: 'pull_request',
  E2E_REQUESTED: 'true',
  SCOPE: 'full',
  MERGE_APPROVED: 'true',
  PR_APPROVED_NOW: 'true',
  REUSE_RESULT: 'success',
  RUN_CHECKS: 'true',
  CHECK_RESULT: 'success',
  NATIVE_RESULT: 'success',
  DESKTOP_RESULT: 'success',
  ANDROID_RESULT: 'success',
};

function validate(overrides: Record<string, string> = {}) {
  const result = spawnSync('bash', [new URL('./ci-validation.sh', import.meta.url).pathname], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...passing, ...overrides },
  });
  assert.ifError(result.error);
  return result;
}

test('an unlabeled PR cannot pass validation, even with successful dependencies', () => {
  const result = validate({ E2E_REQUESTED: 'false', MERGE_APPROVED: 'false' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Apply "run e2e" for testing/);
});

test('E2E without merge approval cannot pass validation, even after all tests pass', () => {
  for (const MERGE_APPROVED of ['false', '']) {
    const result = validate({ MERGE_APPROVED });
    assert.equal(result.status, 1);
    assert.match(
      result.stdout,
      /Checks and both E2E projects passed, but merge approval is still required/,
    );
  }
  const failed = validate({ MERGE_APPROVED: 'false', DESKTOP_RESULT: 'failure' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /Desktop E2E must pass/);
});

test('a merge-approved PR passes only when every prerequisite succeeds', () => {
  assert.equal(validate().status, 0);
  for (const key of [
    'REUSE_RESULT',
    'CHECK_RESULT',
    'NATIVE_RESULT',
    'DESKTOP_RESULT',
    'ANDROID_RESULT',
  ]) {
    for (const value of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ [key]: value }).status, 1, `${key}=${value} must block merging`);
    }
  }
});

test('main, manual dispatch and merge queue run full validation without a PR label', () => {
  for (const EVENT_NAME of ['push', 'workflow_dispatch', 'merge_group']) {
    assert.equal(validate({ EVENT_NAME, MERGE_APPROVED: 'false' }).status, 0);
    assert.equal(validate({ EVENT_NAME, ANDROID_RESULT: 'skipped' }).status, 1);
  }
});

test('main/tag CI can reuse an independently verified full pass', () => {
  const skipped = {
    RUN_CHECKS: 'false',
    CHECK_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  for (const EVENT_NAME of ['push', 'workflow_dispatch']) {
    assert.equal(validate({ ...skipped, EVENT_NAME }).status, 0);
    assert.equal(validate({ ...skipped, EVENT_NAME, REUSE_RESULT: 'failure' }).status, 1);
  }
  for (const EVENT_NAME of ['pull_request', 'merge_group', '']) {
    assert.equal(validate({ ...skipped, EVENT_NAME }).status, 1);
  }
});

test('a PR label change can reuse full CI only with verified current approval', () => {
  const reused = {
    EVENT_ACTION: 'labeled',
    RUN_CHECKS: 'false',
    PR_CI_SOURCE: '12345',
    PR_APPROVED_NOW: 'true',
    CHECK_RESULT: 'skipped',
    NATIVE_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  const result = validate(reused);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Full CI already passed for this merge commit in run 12345/);
  assert.equal(validate({ ...reused, EVENT_ACTION: 'unlabeled' }).status, 1);
  assert.match(
    validate({ ...reused, MERGE_APPROVED: 'false' }).stdout,
    /but merge approval is still required/,
  );
  for (const [key, value] of [
    ['REUSE_RESULT', 'failure'],
    ['EVENT_ACTION', 'synchronize'],
    ['EVENT_NAME', 'merge_group'],
    ['SCOPE', 'docs'],
    ['E2E_REQUESTED', 'false'],
    ['PR_CI_SOURCE', ''],
    ['PR_CI_SOURCE', 'unknown'],
    ['MERGE_APPROVED', 'false'],
    ['PR_APPROVED_NOW', ''],
    ['PR_APPROVED_NOW', 'false'],
  ]) {
    assert.equal(validate({ ...reused, [key]: value }).status, 1, `${key}=${value}`);
  }
});

test('a documentation-only PR or main push passes on checks alone', () => {
  const docs = {
    SCOPE: 'docs',
    E2E_REQUESTED: 'false',
    NATIVE_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  for (const EVENT_NAME of ['pull_request', 'push']) {
    const result = validate({ ...docs, EVENT_NAME });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /E2E is not required for a documentation-only change/);
    for (const CHECK_RESULT of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ ...docs, EVENT_NAME, CHECK_RESULT }).status, 1);
    }
    assert.equal(validate({ ...docs, EVENT_NAME, REUSE_RESULT: 'failure' }).status, 1);
  }
  // Skipped E2E stays a failure wherever the change was not read, or was read as code.
  for (const EVENT_NAME of ['workflow_dispatch', 'merge_group', '']) {
    assert.equal(validate({ ...docs, EVENT_NAME }).status, 1);
  }
  for (const SCOPE of ['full', '']) {
    assert.equal(validate({ ...docs, SCOPE }).status, 1);
    assert.equal(validate({ ...docs, SCOPE, EVENT_NAME: 'push' }).status, 1);
  }
});

test('a documentation-only PR still needs merge approval, and tests when asked to', () => {
  const unapproved = validate({
    SCOPE: 'docs',
    E2E_REQUESTED: 'false',
    MERGE_APPROVED: 'false',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  });
  assert.equal(unapproved.status, 1);
  assert.match(
    unapproved.stdout,
    /documentation-only change, but merge approval is still required/,
  );
  // `run e2e` requested the suite, so its result counts again.
  assert.equal(validate({ FORCE_FULL: 'true' }).status, 0);
  assert.equal(validate({ FORCE_FULL: 'true', ANDROID_RESULT: 'failure' }).status, 1);
  assert.equal(validate({ FORCE_FULL: 'true', DESKTOP_RESULT: 'skipped' }).status, 1);
});

test('missing test-plan outputs cannot turn skipped jobs into successful validation', () => {
  assert.equal(validate({ RUN_CHECKS: '' }).status, 1);
  assert.equal(validate({ E2E_REQUESTED: '' }).status, 1);
});

test('a scoped result requires its promised jobs, approval and the right event', () => {
  const skipped = {
    NATIVE_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
    SELECTED_RESULT: 'skipped',
  };
  const plans = {
    server: { NATIVE_RESULT: 'skipped' },
    web: {},
    specs: { ...skipped, SELECTED_RESULT: 'success' },
    native: { ...skipped, NATIVE_RESULT: 'success', E2E_REQUESTED: 'false' },
  };
  for (const [SCOPE, results] of Object.entries(plans)) {
    const plan = { SCOPE, ...results };
    assert.equal(validate(plan).status, 0, SCOPE);
    for (const [key, value] of [
      ['MERGE_APPROVED', 'false'],
      ['PR_APPROVED_NOW', 'false'],
      ['FORCE_FULL', 'true'],
      ['EVENT_NAME', 'push'],
      ['EVENT_NAME', 'workflow_dispatch'],
      ['CHECK_RESULT', 'skipped'],
    ]) {
      assert.equal(validate({ ...plan, [key]: value }).status, 1);
    }
    for (const value of ['skipped', 'failure', 'cancelled', '']) {
      for (const key of ['NATIVE_RESULT', 'DESKTOP_RESULT', 'ANDROID_RESULT', 'SELECTED_RESULT']) {
        if (
          ({ SELECTED_RESULT: 'skipped', ...passing, ...plan } as Record<string, string>)[key] ===
          'success'
        ) {
          assert.equal(validate({ ...plan, [key]: value }).status, 1, `${SCOPE} ${key}=${value}`);
        }
      }
    }
  }
  for (const SCOPE of ['', 'other']) assert.equal(validate({ SCOPE }).status, 1);
});

test('within CI only main can reuse a PR tree and a tag dispatch still runs full CI', () => {
  const plan = { RUN_CHECKS: 'false', PR_CI_SOURCE: '123', CHECK_RESULT: 'skipped' };
  assert.equal(validate({ ...plan, EVENT_NAME: 'push' }).status, 0);
  assert.equal(validate({ ...plan, EVENT_NAME: 'push', PR_CI_SOURCE: 'bad' }).status, 1);
  assert.equal(validate({ ...plan, EVENT_NAME: 'workflow_dispatch' }).status, 1);
});

const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');

const expression = (pattern: RegExp) => {
  const source = workflow.match(pattern)?.[1];
  assert.ok(source, String(pattern));
  return source.replaceAll('github.event.pull_request.labels.*.name', 'labels');
};
const gateName = expression(/name: \$\{\{ (.+\|\| 'validation') \}\}/);

test('before approval the checks that ran decide, and nothing else opts in', () => {
  const waiting = { BEFORE_APPROVAL: 'true', MERGE_APPROVED: 'false', PR_APPROVED_NOW: '' };
  const notRequested = {
    ...waiting,
    E2E_REQUESTED: 'false',
    SELECTED_RESULT: 'skipped',
    DESKTOP_RESULT: 'skipped',
    ANDROID_RESULT: 'skipped',
  };
  for (const SCOPE of ['full', 'web', 'server', 'specs', 'native', 'docs']) {
    const plan = { ...notRequested, SCOPE };
    const result = validate(plan);
    assert.equal(result.status, 0, SCOPE);
    assert.match(result.stdout, /Merging still needs the "merge on pass" label/);
    // The same results must still fail the check that allows merging.
    for (const BEFORE_APPROVAL of ['false', '']) {
      assert.equal(validate({ ...plan, BEFORE_APPROVAL }).status, 1, SCOPE);
    }
    for (const value of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ ...plan, REUSE_RESULT: value }).status, 1);
      assert.equal(validate({ ...plan, CHECK_RESULT: value }).status, 1);
      if (['full', 'web', 'native'].includes(SCOPE)) {
        assert.equal(validate({ ...plan, NATIVE_RESULT: value }).status, 1);
      }
    }
  }
  // `run e2e` asked for the suite, so it counts before approval too.
  assert.equal(validate(waiting).status, 0);
  for (const key of ['DESKTOP_RESULT', 'ANDROID_RESULT']) {
    for (const value of ['failure', 'cancelled', 'skipped', '']) {
      assert.equal(validate({ ...waiting, [key]: value }).status, 1);
    }
  }
  const rejected: Record<string, string>[] = [
    { MERGE_APPROVED: 'true' },
    { MERGE_APPROVED: '' },
    { EVENT_NAME: 'push' },
    { EVENT_NAME: 'merge_group' },
    { E2E_REQUESTED: '' },
    { FORCE_FULL: 'true' },
    { RUN_CHECKS: '' },
    { RUN_CHECKS: 'false', EVENT_ACTION: 'labeled', PR_CI_SOURCE: '123' },
  ];
  for (const overrides of rejected) {
    assert.equal(validate({ ...notRequested, ...overrides }).status, 1, JSON.stringify(overrides));
  }
});

test('only a confirmed wait renames the gate; every other path reports validation', () => {
  const guard = expression(/ {2}waiting:\n(?: {4}.*\n)*? {4}if: (.+)\n/);
  assert.match(
    workflow,
    /BEFORE_APPROVAL: \$\{\{ needs\.waiting\.outputs\.confirmed == github\.run_attempt \}\}/,
  );
  const contains = (values: string[], value: string) => values.includes(value);
  const name = (reuse: string, confirmed?: string) =>
    runInNewContext(gateName, {
      github: { event_name: 'pull_request', run_attempt: '2' },
      needs: { reuse: { result: reuse, outputs: {} }, waiting: { outputs: { confirmed } } },
    });
  for (const reuse of ['success', 'failure', 'cancelled']) {
    // A skipped, failed or cancelled `waiting` job has no output. A rerun of the gate alone
    // has the output of an earlier attempt.
    for (const confirmed of [undefined, '', '1']) {
      assert.equal(name(reuse, confirmed), 'validation');
    }
    assert.equal(name(reuse, '2'), 'checks before approval');
    for (const [event_name, action, label, labels, waits] of [
      ['pull_request', 'opened', undefined, [], true],
      ['pull_request', 'synchronize', undefined, ['run e2e'], true],
      ['pull_request', 'reopened', undefined, [], true],
      ['pull_request', 'labeled', 'run e2e', ['run e2e'], true],
      ['pull_request', 'unlabeled', 'run e2e', [], true],
      ['pull_request', 'unlabeled', 'merge on pass', [], false],
      ['pull_request', 'unlabeled', 'merge on pass', ['run e2e'], false],
      ['pull_request', 'labeled', 'merge on pass', ['merge on pass'], false],
      ['pull_request', 'synchronize', undefined, ['merge on pass'], false],
      ['pull_request', 'reopened', undefined, ['merge on pass'], false],
      ['pull_request', 'unlabeled', 'run e2e', ['merge on pass'], false],
      ['push', undefined, undefined, [], false],
      ['merge_group', 'checks_requested', undefined, [], false],
      ['workflow_dispatch', undefined, undefined, [], false],
    ] as const) {
      const runs = runInNewContext(guard, {
        always: () => true,
        contains,
        labels,
        github: { event_name, event: { action, label: { name: label } } },
        needs: { reuse: { result: reuse } },
      });
      assert.equal(runs, waits, `${event_name} ${action} ${label} [${labels}]`);
    }
  }
});

test('rerunning only the gate says to rerun all jobs', () => {
  const guard = expression(/- name: Explain a rerun of the gate alone\n +if: (.+)\n/);
  for (const [confirmed, explains] of [
    [undefined, false],
    ['', false],
    ['1', true],
    ['2', false],
  ] as const) {
    const context = {
      github: { run_attempt: '2' },
      needs: { waiting: { outputs: { confirmed } } },
    };
    assert.equal(Boolean(runInNewContext(guard, context)), explains);
  }
});

test('a replaced draft run stays silent, and validation never does', () => {
  const guard = expression(/ {2}gate:\n(?: {4}.*\n)*? {4}if: (.+)\n/);
  for (const isCancelled of [true, false]) {
    for (const reuse of ['success', 'failure', 'cancelled', 'skipped']) {
      for (const confirmed of [undefined, '', '1', '2']) {
        const context = {
          github: { event_name: 'pull_request', run_attempt: '2' },
          always: () => true,
          cancelled: () => isCancelled,
          needs: { reuse: { result: reuse, outputs: {} }, waiting: { outputs: { confirmed } } },
        };
        const reports = runInNewContext(guard, context);
        const silent = reuse === 'skipped' || (isCancelled && confirmed === '2');
        assert.equal(reports, !silent);
        if (silent) assert.notEqual(runInNewContext(gateName, context), 'validation');
      }
    }
  }
});

test('only an approved run in which nothing failed settles an older red draft check', () => {
  const guard = expression(/ {2}settled:\n(?: {4}.*\n)*? {4}if: \$\{\{ (.+) \}\}\n/);
  const name = expression(/ {2}settled:\n {4}name: \$\{\{ (.+) \}\}\n/);
  const settles = (overrides: object) => {
    const context = {
      failure: () => false,
      cancelled: () => false,
      contains: (values: string[], value: string) => values.includes(value),
      labels: ['merge on pass'],
      github: { event_name: 'pull_request' },
      needs: { reuse: { result: 'success' } },
      ...overrides,
    };
    return [runInNewContext(guard, context), runInNewContext(name, context)];
  };
  assert.deepEqual(settles({}), [true, 'checks before approval']);
  // On a draft it must not share the gate's name, even skipped.
  assert.deepEqual(settles({ labels: ['run e2e'] }), [false, 'settled checks']);
  for (const overrides of [
    { failure: () => true },
    { cancelled: () => true },
    { needs: { reuse: { result: 'skipped' } } },
    { github: { event_name: 'push' } },
  ]) {
    assert.equal(settles(overrides)[0], false);
  }
});

test('any validation that could still allow a merge keeps the strict name', async () => {
  const script = workflow.match(/id: standing\n[\s\S]*?script: \|\n((?: {12}.*\n)+)/)?.[1];
  assert.ok(script);
  const confirmed = async (conclusions: (string | null)[]) => {
    const outputs: Record<string, unknown> = {};
    const listForRef = () => {};
    await runInNewContext(`(async () => {${script}})()`, {
      process: { env: { GITHUB_RUN_ATTEMPT: '2' } },
      context: {
        repo: { owner: 'example', repo: 'throw' },
        payload: { pull_request: { head: { sha: 'abc' } } },
      },
      core: {
        info: () => {},
        setOutput: (key: string, value: unknown) => {
          outputs[key] = value;
        },
      },
      github: {
        rest: { checks: { listForRef } },
        paginate: async (method: unknown, options: Record<string, unknown>) => {
          assert.equal(method, listForRef);
          // Every attempt and every run on the PR's head, not on its merge commit.
          assert.equal(options.ref, 'abc');
          assert.equal(options.check_name, 'validation');
          assert.equal(options.filter, 'all');
          return conclusions.map((conclusion) => ({ conclusion, status: 'x', html_url: '' }));
        },
      },
    });
    return outputs.confirmed;
  };
  assert.equal(await confirmed([]), '2');
  assert.equal(await confirmed(['failure', 'cancelled', 'timed_out']), '2');
  for (const conclusion of ['success', 'neutral', 'skipped', 'action_required', 'stale', null]) {
    assert.equal(await confirmed([conclusion]), '');
    // A later failure may not be the one GitHub reads.
    assert.equal(await confirmed(['failure', conclusion, 'failure']), '');
  }
});

test('a manual run is validation only for a commit known to be on main', () => {
  assert.match(workflow, /on_main: \$\{\{ steps\.main\.outputs\.contains \}\}/);
  const guard = expression(/ {2}gate:\n(?: {4}.*\n)*? {4}if: (.+)\n/);
  const gate = (event_name: string, result: string, on_main?: string, isCancelled = false) => {
    const context = {
      github: { event_name, run_attempt: '2' },
      always: () => true,
      cancelled: () => isCancelled,
      needs: { reuse: { result, outputs: { on_main } }, waiting: { outputs: {} } },
    };
    return [runInNewContext(guard, context), runInNewContext(gateName, context)];
  };
  for (const result of ['success', 'failure', 'cancelled']) {
    for (const isCancelled of [false, true]) {
      assert.deepEqual(gate('workflow_dispatch', result, 'true', isCancelled), [
        true,
        'validation',
      ]);
      // A skipped, failed or cancelled lookup has no output.
      for (const onMain of [undefined, '', 'false']) {
        assert.deepEqual(gate('workflow_dispatch', result, onMain, isCancelled), [
          true,
          'manual checks',
        ]);
      }
      // No other event looks, and each still reports the required check.
      for (const event of ['push', 'merge_group', 'pull_request']) {
        assert.deepEqual(gate(event, result, undefined, isCancelled), [true, 'validation']);
      }
    }
  }
});

test('the lookup goes by the commit, and a failed one neither says yes nor fails CI', async () => {
  const step = workflow.match(/ {6}- name: Look for a manually.*\n(?: {8}.*\n)+/)?.[0];
  const script = step?.match(/script: \|\n((?: {12}.*\n)+)/)?.[1];
  assert.ok(step && script);
  assert.match(step, /^ {8}id: main$/m);
  assert.match(step, /^ {8}if: github\.event_name == 'workflow_dispatch'$/m);
  // A release waits for this run and rejects one that failed.
  assert.match(step, /^ {8}continue-on-error: true$/m);
  const contains = async (ref: string, status: string | Error) => {
    const outputs: Record<string, unknown> = {};
    const compareCommitsWithBasehead = async (options: Record<string, unknown>) => {
      assert.equal(options.basehead, 'refs/heads/main...abc');
      if (status instanceof Error) throw status;
      return { data: { status } };
    };
    const run = runInNewContext(`(async () => {${script}})()`, {
      context: { repo: { owner: 'example', repo: 'throw' }, sha: 'abc', ref },
      core: {
        info: () => {},
        setOutput: (key: string, value: unknown) => {
          outputs[key] = value;
        },
      },
      github: { rest: { repos: { compareCommitsWithBasehead } } },
    });
    if (status instanceof Error) await assert.rejects(run);
    else await run;
    return outputs.contains;
  };
  // A tag gets the same answer as a branch: yes for a release, no on a PR's commit.
  for (const ref of ['refs/heads/main', 'refs/heads/feature', 'refs/tags/v1.2.3']) {
    assert.equal(await contains(ref, 'identical'), true);
    assert.equal(await contains(ref, 'behind'), true);
    assert.equal(await contains(ref, 'ahead'), false);
    assert.equal(await contains(ref, 'diverged'), false);
    assert.equal(await contains(ref, new Error('Not Found')), undefined);
  }
});

test('only an approved PR records the evidence main and releases accept', () => {
  const guard = expression(/- name: Validated PR .+\n +if: (.+)\n/);
  for (const labels of [[], ['run e2e'], ['merge on pass']]) {
    const records = runInNewContext(guard, {
      contains: (values: string[], value: string) => values.includes(value),
      labels,
      github: { event_name: 'pull_request' },
      needs: { reuse: { outputs: { parent: 'abc' } } },
    });
    assert.equal(records, labels.includes('merge on pass'));
  }
});

test('unrelated labels cannot cancel tests or issue a passing validation check', () => {
  assert.match(workflow, /types: \[opened, synchronize, reopened, labeled, unlabeled\]/);
  const group = workflow.match(/group: ci-\$\{\{ (.+) \}\}/)?.[1];
  const guard = workflow.match(/reuse:\n {4}if: \$\{\{ (.+) \}\}/)?.[1];
  assert.ok(group && guard);
  for (const label of ['', 'maintenance', 'ai review', 'run e2e', 'merge on pass']) {
    const relevant = !label || label === 'run e2e' || label === 'merge on pass';
    const context = {
      github: {
        event_name: 'pull_request',
        event: { label: label ? { name: label } : undefined, pull_request: { number: 7 } },
        run_id: 100,
        run_attempt: '1',
      },
      format: (_pattern: string, n: number) => `pr-${n}`,
      needs: {
        reuse: { result: relevant ? 'success' : 'skipped', outputs: {} },
        waiting: { outputs: {} },
      },
    };
    assert.equal(runInNewContext(group, context), relevant ? 'pr-7' : 100);
    assert.equal(runInNewContext(guard, context), relevant);
    assert.equal(runInNewContext(gateName, context) === 'validation', relevant);
  }
});

test('only approval or a full test request starts PR E2E', () => {
  const expression = workflow.match(/^\s+E2E_REQUESTED: \$\{\{ (steps\..+) \}\}$/m)?.[1];
  assert.ok(expression);
  assert.match(
    workflow,
    /FORCE_FULL: \$\{\{ contains\(github.event.pull_request.labels.\*.name, 'run e2e'\) \}\}/,
  );
  assert.match(
    workflow,
    /MERGE_APPROVED: \$\{\{ contains\(github.event.pull_request.labels.\*.name, 'merge on pass'\) \}\}/,
  );
  for (const event of ['pull_request', 'push', 'workflow_dispatch', 'merge_group']) {
    for (const labels of [
      [],
      ['maintenance'],
      ['run e2e'],
      ['merge on pass'],
      ['run e2e', 'merge on pass'],
    ]) {
      for (const scope of ['full', 'docs', 'web', 'native', 'server', 'specs']) {
        const requested = runInNewContext(
          expression.replaceAll('github.event.pull_request.labels.*.name', 'labels'),
          {
            github: { event_name: event },
            steps: { scope: { outputs: { scope } } },
            labels,
            contains: (values: string[], value: string) => values.includes(value),
          },
        );
        assert.equal(
          requested,
          !['docs', 'native'].includes(scope) &&
            (event !== 'pull_request' ||
              labels.includes('run e2e') ||
              labels.includes('merge on pass')),
        );
      }
    }
  }
});

test('only the integration files run again in Docker, on one server or full shard', () => {
  const command = workflow.match(
    /- if: (.+)\n +run: \.\/scripts\/dev\.sh exec pnpm --filter @throw\/server test \.integration\.test\.ts/,
  );
  assert.ok(command);
  assert.doesNotMatch(workflow, /dev\.sh test\b/);
  for (const scope of ['web', 'server', 'full', 'specs']) {
    const shards: (string | number)[][] = ['desktop', 'android', 'selected'].flatMap((PROJECT) =>
      [1, 2, 3]
        .filter((shard) =>
          runInNewContext(command[1], {
            env: { PROJECT },
            matrix: { shard },
            needs: { reuse: { outputs: { scope } } },
          }),
        )
        .map((shard) => [PROJECT, shard]),
    );
    assert.deepEqual(shards, ['server', 'full'].includes(scope) ? [['android', 1]] : []);
  }
});

test('the check runner only tests and builds affected packages', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'ci-check-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  for (const program of ['pnpm', 'node']) {
    writeFileSync(join(path, program), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  }
  const run = (scope: string) =>
    spawnSync('bash', [new URL('./ci-check.sh', import.meta.url).pathname, scope], {
      cwd: path,
      encoding: 'utf8',
      env: { PATH: `${path}:${process.env.PATH}` },
    });
  const common = ['brand:check', 'lint', 'typecheck', '--test scripts/*.test.ts'];
  for (const scope of ['full', 'docs', 'web', 'server', 'specs', 'native']) {
    const result = run(scope);
    assert.equal(result.status, 0);
    const [shared, ...commands] = result.stdout.trim().split('\n');
    assert.equal(shared, 'scripts/foundation.ts check --remote');
    if (scope === 'full' || scope === 'docs') assert.deepEqual(commands, ['check']);
    else if (scope === 'specs' || scope === 'native') assert.deepEqual(commands, common);
    else
      assert.deepEqual(commands, [
        ...common,
        `--filter @throw/${scope} test`,
        `--filter @throw/${scope} build`,
      ]);
  }
  assert.equal(run('unknown').status, 1);
});

test('all Postgres-dependent tests are included by the Docker filter', () => {
  const paths = globSync('apps/server/src/**/*.test.ts');
  assert.ok(paths.length > 0);
  for (const path of paths) {
    if (readFileSync(path, 'utf8').includes('THROW_TEST_POSTGRES')) {
      assert.ok(path.endsWith('.integration.test.ts'), path);
    }
  }
});

test('the full suite runs on main on a schedule, which is what lets a merge run only check', (t) => {
  assert.ok(hasSchedule(workflow));
  const cron = workflow.match(/- cron: '(\d+) ([\d,]+) \* \* \*'/);
  assert.ok(cron);
  const hours = cron[2].split(',').map(Number);
  assert.deepEqual(
    hours.map((hour) => hour - hours[0]),
    [0, 4, 8, 12, 16, 20],
  );
  assert.match(workflow, /id: exact\n +if: .*github\.event_name == 'schedule'\n/);

  const e2e = expression(/^\s+E2E_REQUESTED: \$\{\{ (steps\..+) \}\}$/m);
  const requested = (event_name: string, scope: string) =>
    runInNewContext(e2e, {
      github: { event_name },
      steps: { scope: { outputs: { scope } } },
      labels: [],
      contains: () => false,
    });
  assert.equal(requested('push', 'merged'), false);
  assert.equal(requested('schedule', 'full'), true);
  const android = expression(/android-build:\n(?: {4}.*\n)*? {4}if: (.+)\n/);
  const builds = (scope: string) =>
    runInNewContext(android, {
      needs: { reuse: { outputs: { run_checks: 'true', scope } } },
      contains: (values: string[], value: string) => values.includes(value),
      fromJSON: JSON.parse,
    });
  assert.deepEqual([builds('merged'), builds('full')], [false, true]);

  // A merge still looks for the PR's result first, and never does so for a full run.
  const script = workflow.match(/id: ci\n[\s\S]*?run: \|\n((?: {10}.*\n)+)/)?.[1];
  assert.ok(script);
  const cwd = mkdtempSync(join(tmpdir(), 'ci-decide-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'node'), '#!/bin/sh\necho reuse=asked >> "$GITHUB_OUTPUT"\n', {
    mode: 0o755,
  });
  const decide = (env: Record<string, string>) => {
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    const { status, stderr } = spawnSync('bash', ['-e', '-c', script], {
      encoding: 'utf8',
      // With a socket as its input, bash would read the user's own startup files.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: `${cwd}:${process.env.PATH}`,
        GITHUB_OUTPUT: output,
        GITHUB_RUN_ATTEMPT: '1',
        ...env,
      },
    });
    assert.equal(status, 0, stderr);
    return readFileSync(output, 'utf8').trim().split('\n')[1];
  };
  const merge = { SCOPE: 'merged', E2E_REQUESTED: 'false', SINGLE_PUSH: 'true' };
  assert.equal(decide(merge), 'reuse=asked');
  assert.equal(decide({ ...merge, SINGLE_PUSH: 'false' }), 'run_checks=true');
  assert.equal(decide({ ...merge, GITHUB_RUN_ATTEMPT: '2' }), 'run_checks=true');
  assert.equal(decide({ ...merge, NEEDS_CHECKS: 'false' }), 'run_checks=false');
  const scheduled = { SCOPE: 'full', E2E_REQUESTED: 'true', SINGLE_PUSH: 'false' };
  assert.equal(decide(scheduled), 'run_checks=true');
});

test('a PR goes without the Android build only when its plan says so', () => {
  const skipped = { BUILD_ANDROID: 'false', NATIVE_RESULT: 'skipped' };
  for (const SCOPE of ['full', 'web']) {
    const result = validate({ ...skipped, SCOPE });
    assert.equal(result.status, 0, SCOPE);
    assert.match(result.stdout, /No Android build: this PR changes nothing that it uses/);
    for (const [key, value] of [
      ['BUILD_ANDROID', ''],
      ['BUILD_ANDROID', 'true'],
      ['NATIVE_RESULT', 'failure'],
      ['NATIVE_RESULT', 'cancelled'],
      ['NATIVE_RESULT', ''],
      ['CHECK_RESULT', 'skipped'],
      ['DESKTOP_RESULT', 'skipped'],
      ['ANDROID_RESULT', 'skipped'],
      ['FORCE_FULL', 'true'],
      ['MERGE_APPROVED', 'false'],
    ]) {
      assert.equal(validate({ ...skipped, SCOPE, [key]: value }).status, 1, `${key}=${value}`);
    }
  }
  for (const EVENT_NAME of [
    'push',
    'schedule',
    'workflow_dispatch',
    'workflow_call',
    'merge_group',
  ])
    assert.equal(validate({ ...skipped, EVENT_NAME }).status, 1, EVENT_NAME);

  const noE2e = { E2E_REQUESTED: 'false', DESKTOP_RESULT: 'skipped', ANDROID_RESULT: 'skipped' };
  // A change to the Android project itself always needs the build.
  assert.equal(validate({ ...noE2e, SCOPE: 'native' }).status, 0);
  assert.equal(validate({ ...skipped, ...noE2e, SCOPE: 'native' }).status, 1);
  const waiting = { ...noE2e, BEFORE_APPROVAL: 'true', MERGE_APPROVED: 'false' };
  for (const SCOPE of ['full', 'web']) {
    assert.equal(validate({ ...skipped, ...waiting, SCOPE }).status, 0, SCOPE);
    assert.equal(validate({ ...waiting, SCOPE, NATIVE_RESULT: 'skipped' }).status, 1, SCOPE);
  }
});

test('the workflow hands the Android answer to the job, the gate and the reuse check', () => {
  // The scope step writes these only when the answer is no, so a missing one has to build.
  assert.match(workflow, /^ {6}android: \$\{\{ steps\.scope\.outputs\.android \}\}$/m);
  assert.match(
    workflow,
    /^ {10}EXPECTED_ANDROID: \$\{\{ steps\.scope\.outputs\.expected_android \}\}$/m,
  );
  assert.match(workflow, /^ {10}BUILD_ANDROID: \$\{\{ needs\.reuse\.outputs\.android \}\}$/m);
  const guard = expression(/ {2}android-build:\n(?: {4}.*\n)*? {4}if: (.+)\n/);
  const builds = (scope: string, android?: string) =>
    runInNewContext(guard, {
      needs: { reuse: { outputs: { run_checks: 'true', scope, android } } },
      contains: (values: string[], value: string) => values.includes(value),
      fromJSON: JSON.parse,
    });
  for (const scope of ['full', 'web', 'native']) {
    for (const answer of [undefined, '', 'true']) assert.equal(builds(scope, answer), true);
    assert.equal(builds(scope, 'false'), false);
  }
  for (const scope of ['docs', 'server', 'specs', 'merged']) assert.equal(builds(scope), false);
});

test('the Android job starts no script that a PR could change without that build', () => {
  const job = workflow.match(/^ {2}android-build:\n((?: {4}.*\n| *\n)+)/m)?.[1];
  assert.ok(job);
  assert.match(job, /\.\/gradlew/);
  // Every shell script counts as beside the build, so add one to `androidSetup` in change-scope.ts
  // (shared, so in foundation) before the job starts it.
  const steps = job.split('\n').filter((line) => !line.trim().startsWith('#'));
  assert.deepEqual(
    steps.filter((line) => /scripts\//.test(line)),
    [],
  );
});

test('failures are repeated only once, on the first attempt of a full run on main', () => {
  const guard = expression(/ {2}repeat-failures:\n(?: {4}.*\n)*? {4}if: \$\{\{ (.+) \}\}\n/);
  // docs/ci.md and foundation's tools/watch-full-runs.ts go by this name.
  assert.match(workflow, / {2}repeat-failures:\n {4}name: repeat failures\n/);
  const repeats = (overrides: {
    event_name?: string;
    run_attempt?: string;
    outputs?: object;
    result?: string;
    isCancelled?: boolean;
  }) =>
    runInNewContext(guard.replace('needs.*.result', 'results'), {
      cancelled: () => overrides.isCancelled ?? false,
      contains: (values: string[], value: string) => values.includes(value),
      results: ['success', overrides.result ?? 'failure'],
      github: {
        event_name: overrides.event_name ?? 'schedule',
        run_attempt: overrides.run_attempt ?? '1',
      },
      needs: { reuse: { outputs: { run_checks: 'true', scope: 'full', ...overrides.outputs } } },
    });
  assert.equal(repeats({}), true);
  assert.equal(repeats({ event_name: 'workflow_dispatch', outputs: { on_main: 'true' } }), true);
  assert.equal(repeats({ event_name: 'workflow_dispatch' }), false);
  for (const event_name of ['pull_request', 'push', 'merge_group']) {
    assert.equal(repeats({ event_name }), false);
  }
  assert.equal(repeats({ run_attempt: '2' }), false);
  assert.equal(repeats({ isCancelled: true }), false);
  assert.equal(repeats({ outputs: { run_checks: 'false' } }), false);
  for (const result of ['success', 'skipped', 'cancelled']) {
    assert.equal(repeats({ result }), false);
  }
});

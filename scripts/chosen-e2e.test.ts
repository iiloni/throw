import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { countTests, divide, readInputs, runArguments, selection } from './chosen-e2e.ts';

const inputs = { SPECS: 'e2e/tasks.spec.ts', LAYOUT: 'desktop', REPEAT: '1', MACHINES: '1' };
const read = (changes: Record<string, string>) =>
  readInputs({ ...inputs, ...changes }, (path) => path !== 'e2e/missing.spec.ts');

test('reads specs, a name, or both', () => {
  assert.deepEqual(
    read({ SPECS: ' e2e/tasks.spec.ts  e2e/tags.spec.ts e2e/tasks.spec.ts' }).specs,
    ['tasks.spec.ts', 'tags.spec.ts'],
  );
  assert.equal(read({ SPECS: '', NAME: ' drag ' }).name, 'drag');
  assert.throws(() => read({ SPECS: ' ', NAME: ' ' }), /Give specs/);
});

test('refuses bad inputs', () => {
  for (const REPEAT of ['', '0', '-1', '1.5', '1e2', '201', 'two', '5; ls'])
    assert.throws(() => read({ REPEAT }), /repeat must be/, REPEAT);
  for (const MACHINES of ['', '0', '5', '40'])
    assert.throws(() => read({ MACHINES }), /machines must be/, MACHINES);
  for (const LAYOUT of ['', 'firefox', 'toString'])
    assert.throws(() => read({ LAYOUT }), /layout must be/, LAYOUT);
  for (const SPECS of [
    'tasks.spec.ts',
    'e2e/helpers.ts',
    'e2e/.*.spec.ts',
    'e2e/../a.spec.ts',
    '--ui',
  ])
    assert.throws(() => read({ SPECS }), /is not a spec/, SPECS);
  assert.throws(() => read({ SPECS: 'e2e/missing.spec.ts' }), /does not exist/);
});

// Playwright compiles the pattern with these flags, so capitals don't matter.
test('a name is literal, and matches titles rather than file or project names', () => {
  const grep = selection([], 'moves (a|b) + c', 'desktop').at(-1)?.replace('--grep=', '') ?? '';
  assert.match('desktop board.spec.ts phone moves (a|b) + c again', new RegExp(grep, 'gi'));
  assert.doesNotMatch('desktop board.spec.ts moves a + c', new RegExp(grep, 'gi'));
  // As Playwright's own output separates a group from its test.
  assert.equal(selection([], 'phone › adds', 'desktop').at(-1), '--grep=\\.spec\\.ts .*phone adds');
  const board = selection([], 'board', 'desktop').at(-1)?.replace('--grep=', '') ?? '';
  assert.doesNotMatch('desktop board.spec.ts adds a card', new RegExp(board, 'gi'));
});

test('files are matched exactly and API tests run with every layout', () => {
  assert.deepEqual(selection(['tasks.spec.ts'], '', 'both'), [
    '/e2e/tasks\\.spec\\.ts$',
    '--project=desktop',
    '--project=android',
    '--project=api',
  ]);
});

test('counts the tests of each file, also in describe blocks', () => {
  const spec = (tests: number, status = 'expected') => ({
    tests: Array.from({ length: tests }, () => ({ status })),
  });
  const suites = [
    { file: 'a.spec.ts', specs: [spec(2)], suites: [{ file: 'a.spec.ts', specs: [spec(1)] }] },
    { file: 'b.spec.ts', specs: [spec(1, 'skipped')] },
  ];
  assert.deepEqual(Object.fromEntries(countTests(suites)), { 'a.spec.ts': 3, 'b.spec.ts': 1 });
  assert.deepEqual(Object.fromEntries(countTests(suites, true)), {
    'a.spec.ts': 3,
    'b.spec.ts': 0,
  });
});

test('every division runs each test as often as asked, with no idle machine', () => {
  const files = [7, 1, 1, 3, 2].map((count, index) => [`${index}.spec.ts`, count] as const);
  for (let size = 1; size <= files.length; size++) {
    for (let repeat = 1; repeat <= 21; repeat++) {
      for (let machines = 1; machines <= 4; machines++) {
        const shares = divide(new Map(files.slice(0, size)), repeat, machines);
        assert.ok(shares.length <= machines);
        assert.ok(shares.every((share) => share.repeat > 0 && share.specs.length > 0));
        for (const [file] of files.slice(0, size)) {
          const runs = shares.filter(({ specs }) => specs.includes(file));
          assert.equal(
            runs.reduce((sum, share) => sum + share.repeat, 0),
            repeat,
          );
        }
      }
    }
  }
  assert.deepEqual(
    divide(new Map([['a.spec.ts', 1]]), 20, 3).map((share) => share.repeat),
    [7, 7, 6],
  );
});

test('one large file does not keep its repeats on one machine', () => {
  const tests = { 'a.spec.ts': 40, 'b.spec.ts': 1, 'c.spec.ts': 1, 'd.spec.ts': 1 };
  const shares = divide(new Map(Object.entries(tests)), 3, 4);
  assert.deepEqual(
    shares.map((share) => [share.repeat, share.specs.length]),
    [
      [1, 4],
      [1, 4],
      [1, 4],
    ],
  );
  const even = divide(new Map(Object.entries({ ...tests, 'a.spec.ts': 1 })), 1, 4);
  assert.deepEqual(
    even.map((share) => share.specs.length),
    [1, 1, 1, 1],
  );
});

test('runs have no retries, and keep a trace of a failure', () => {
  const args = runArguments({ number: 1, repeat: 5, specs: ['a.spec.ts'] }, '', 'android', '1');
  for (const arg of ['--workers=1', '--repeat-each=5', '--retries=0', '--trace=retain-on-failure'])
    assert.ok(args.includes(arg), arg);
  assert.throws(() => runArguments({ number: 1, repeat: 1, specs: [] }, '', 'both', ''), /workers/);
});

const workflow = readFileSync(new URL('../.github/workflows/e2e.yml', import.meta.url), 'utf8');

test('the workflow only starts by hand, reads only, and writes no cache', () => {
  assert.match(workflow, /^on:\n {2}workflow_dispatch:\n {4}inputs:\n/m);
  assert.doesNotMatch(workflow, /^ {2}(push|pull_request|schedule|workflow_call|workflow_run)\b/m);
  assert.deepEqual(workflow.match(/^ *permissions:\n.*\n/gm), ['permissions:\n  contents: read\n']);
  assert.doesNotMatch(workflow, /secrets\.|cache-to:|^ *cache:|actions\/cache@/m);
  assert.match(workflow, /cache-binary: false/);
});

test('inputs only reach the shell through the environment', () => {
  const lines = workflow.split('\n').filter((line) => line.includes('inputs.'));
  for (const line of lines) assert.match(line, /^(run-name| {2}[A-Z]+): /, line);
});

test('no job takes a name that CI, a release or branch protection looks for', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const jobs = (text: string) => {
    const body = text.slice(text.indexOf('\njobs:'));
    return [...body.matchAll(/^ {2}([\w-]+):$|^ {4}name: (.+)$/gm)].map((m) => m[1] ?? m[2]);
  };
  const taken = jobs(ci);
  assert.ok(taken.includes('check') && taken.includes('e2e (desktop)'));
  assert.ok(jobs(workflow).length >= 6);
  for (const name of jobs(workflow)) {
    assert.ok(!taken.includes(name), name);
    assert.doesNotMatch(name, /validation|checks/);
  }
});

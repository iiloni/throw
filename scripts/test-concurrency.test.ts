import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('Playwright scales only local runs and accepts positive worker overrides', async () => {
  process.env.E2E_BASE_URL = 'http://localhost';
  const { workerCount } = await import('../playwright.config.ts');
  const threshold = 24 * 1024 ** 3;
  assert.equal(workerCount({}, 12, threshold), 4);
  assert.equal(workerCount({}, 11, threshold), 2);
  assert.equal(workerCount({}, 12, threshold - 1), 2);
  assert.equal(workerCount({ E2E_WORKERS: '3' }, 1, 0), 3);
  assert.equal(workerCount({ CI: 'true', E2E_WORKERS: '9' }, 16, threshold), 2);
  for (const value of ['', '0', '-1', '1.5', 'abc']) {
    assert.throws(() => workerCount({ E2E_WORKERS: value }, 12, threshold), /positive integer/);
  }
});

type Env = Record<string, string | undefined>;

// Each test gets its own repos, fake docker and slot pool, so it never queues
// behind (or holds up) real runs on the host's shared pool.
function slotFixture(t: TestContext) {
  if (spawnSync('flock', ['--version']).error) {
    t.skip('requires flock');
    return null;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'throw-test-slots-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  // Stand in for compose exec. Stdin lets the test release a particular holder.
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho admitted\nread -r finish\n', {
    mode: 0o755,
  });
  const turnDir = join(dir, 'slots');
  const repos = new Set<string>();

  function repo(name: string) {
    const root = join(dir, name);
    if (!repos.has(root)) {
      mkdirSync(root);
      const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args]);
      git('init', '-q');
      git(
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        'commit',
        '-qm',
        'fixture',
        '--allow-empty',
      );
      repos.add(root);
    }
    return root;
  }

  function run(tree: string, env: Env, repoName = 'repo') {
    const root = repo(repoName);
    const path = join(root, tree);
    execFileSync('git', ['-C', root, 'worktree', 'add', '-q', '--detach', path]);
    mkdirSync(join(path, 'scripts'));
    for (const name of ['dev.sh', 'worktree-processes.sh']) {
      copyFileSync(join(import.meta.dirname, name), join(path, 'scripts', name));
    }
    writeFileSync(join(path, '.env.worktree'), '');
    const inherited: Env = { ...process.env };
    delete inherited.THROW_TEST_SLOTS;
    delete inherited.DEV_TEST_SLOTS;
    const child = spawn('bash', ['scripts/dev.sh', 'check'], {
      cwd: path,
      detached: true,
      env: {
        ...inherited,
        THROW_WORKTREE_ENV: join(path, '.env.worktree'),
        DEV_TURN_DIR: turnDir,
        PATH: `${bin}:${process.env.PATH}`,
        ...env,
      },
    });
    const closed = once(child, 'close');
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.stdin.end('\n');
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    return {
      path,
      waitFor: async (message: string) => {
        const deadline = Date.now() + 10000;
        while (!output.includes(message)) {
          assert.ok(
            child.exitCode === null && Date.now() < deadline,
            `expected ${message}, got ${output}`,
          );
          await delay(20);
        }
      },
      output: () => output,
      exited: () => closed,
      interrupt: async () => {
        // A terminal sends Ctrl+C to the entire foreground process group.
        assert.ok(child.pid);
        process.kill(-child.pid, 'SIGINT');
        const [code, signal] = await closed;
        assert.ok(code === 130 || signal === 'SIGINT');
      },
      release: async () => {
        child.stdin.end('\n');
        assert.deepEqual(await closed, [0, null]);
      },
    };
  }

  return { dir, run };
}

type Fixture = NonNullable<ReturnType<typeof slotFixture>>;
type Run = ReturnType<Fixture['run']>;

// Fills the pool from fresh worktrees, then checks the next run waits on the
// last slot and that no slot beyond it exists.
async function fill(fixture: Fixture, slots: number, env: Env) {
  const holders: Run[] = [];
  for (let i = 0; i < slots; i++) {
    const holder = fixture.run(`tree-${i}`, env);
    await holder.waitFor('admitted');
    holders.push(holder);
  }
  const waiting = fixture.run(`tree-${slots}`, env);
  await waiting.waitFor(`Slot ${slots}: check in`);
  assert.doesNotMatch(waiting.output(), /admitted/);
  assert.doesNotMatch(waiting.output(), new RegExp(`Slot ${slots + 1}:`));
  for (const holder of holders) assert.ok(waiting.output().includes(holder.path));
  return { holders, waiting };
}

for (const slots of [1, 2]) {
  test(`dev.sh admits ${slots} concurrent worktrees and reuses a released slot`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    const { holders, waiting } = await fill(fixture, slots, {
      THROW_TEST_SLOTS: String(slots),
    });
    const holder = holders.pop();
    assert.ok(holder);
    if (slots === 2) await holder.interrupt();
    else await holder.release();
    await waiting.waitFor('admitted');
    await waiting.release();
    for (const holder of holders) await holder.release();
  });
}

test('dev.sh shares one slot pool between separate repos', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const holder = fixture.run('tree', { DEV_TEST_SLOTS: '1' }, 'throw');
  await holder.waitFor('admitted');
  const waiting = fixture.run('tree', { DEV_TEST_SLOTS: '1' }, 'catch');
  await waiting.waitFor(`Slot 1: check in ${holder.path}`);
  assert.doesNotMatch(waiting.output(), /admitted/);
  await holder.release();
  await waiting.waitFor('admitted');
  await waiting.release();
});

test('dev.sh admits waiting runs in the order they arrived', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const env = { DEV_TEST_SLOTS: '1' };
  const holder = fixture.run('holder', env);
  await holder.waitFor('admitted');
  const first = fixture.run('first', env);
  await first.waitFor('Waiting for a free dev test slot');
  const second = fixture.run('second', env);
  await second.waitFor('Queued behind earlier runs');
  await holder.release();
  await first.waitFor('admitted');
  await second.waitFor(`Slot 1: check in ${first.path}`);
  assert.doesNotMatch(second.output(), /admitted/);
  await first.release();
  await second.waitFor('admitted');
  await second.release();
});

test('THROW_TEST_SLOTS takes precedence over DEV_TEST_SLOTS', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const { holders, waiting } = await fill(fixture, 1, {
    THROW_TEST_SLOTS: '1',
    DEV_TEST_SLOTS: '2',
  });
  await holders[0]?.release();
  await waiting.waitFor('admitted');
  await waiting.release();
});

test('DEV_TEST_SLOTS sets the pool size without THROW_TEST_SLOTS', async (t) => {
  const fixture = slotFixture(t);
  if (!fixture) return;
  const { holders, waiting } = await fill(fixture, 2, { DEV_TEST_SLOTS: '2' });
  await holders[1]?.interrupt();
  await waiting.waitFor('admitted');
  await waiting.release();
  await holders[0]?.release();
});

for (const [env, setting] of [
  [{ DEV_TEST_SLOTS: '0' }, 'DEV_TEST_SLOTS'],
  [{ DEV_TEST_SLOTS: '' }, 'DEV_TEST_SLOTS'],
  [{ THROW_TEST_SLOTS: 'abc', DEV_TEST_SLOTS: '2' }, 'THROW_TEST_SLOTS'],
  [{ THROW_TEST_SLOTS: '1.5' }, 'THROW_TEST_SLOTS'],
] as const) {
  test(`dev.sh rejects ${JSON.stringify(env)}`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    const run = fixture.run('tree', env);
    assert.deepEqual(await run.exited(), [2, null]);
    assert.match(run.output(), new RegExp(`^${setting} must be a positive integer`, 'm'));
    assert.doesNotMatch(run.output(), /admitted/);
  });
}

const GiB = 1024 ** 3;
for (const [cpus, memory, slots] of [
  [16, 30 * GiB, 4],
  [32, 64 * GiB, 4],
  [12, 24 * GiB, 3],
  [11, 64 * GiB, 1],
  [16, 24 * GiB - 1, 1],
] as const) {
  test(`dev.sh detects ${slots} slots on ${cpus} threads and ${memory} bytes`, async (t) => {
    const fixture = slotFixture(t);
    if (!fixture) return;
    // Preloaded into dev.sh's node, so detection sees this host shape.
    const stub = join(fixture.dir, 'host.cjs');
    writeFileSync(
      stub,
      `const os = require('node:os');
os.cpus = () => Array.from({ length: ${cpus} }, () => ({}));
os.totalmem = () => ${memory};
`,
    );
    const { holders, waiting } = await fill(fixture, slots, {
      NODE_OPTIONS: `--require ${stub}`,
    });
    for (const holder of holders) await holder.release();
    await waiting.waitFor('admitted');
    await waiting.release();
  });
}

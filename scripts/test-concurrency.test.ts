import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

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

// turn-queue.test.ts covers the queue itself. This checks that dev.sh goes through it.
test('dev.sh waits for a slot before it runs a check', { timeout: 20_000 }, async (t) => {
  if (spawnSync('flock', ['--version']).error) {
    t.skip('requires flock');
    return;
  }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'throw-dev-turn-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scripts = join(dir, 'scripts');
  const bin = join(dir, 'bin');
  const turnDir = join(dir, 'turns');
  for (const path of [scripts, bin, turnDir]) mkdirSync(path);
  for (const name of [
    'dev.sh',
    'memory-limit.sh',
    'turn-queue.sh',
    'worktree-processes.sh',
    'android-device.sh',
  ]) {
    copyFileSync(join(import.meta.dirname, name), join(scripts, name));
  }
  writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho admitted\n', { mode: 0o755 });
  writeFileSync(join(dir, '.env.worktree'), '');
  execFileSync('git', ['init', '-q', dir]);

  // Holds the only slot until its stdin closes.
  const slot = join(turnDir, 'slot-1.lock');
  const holder = spawn('flock', [slot, 'sh', '-c', 'echo held; cat']);
  t.after(() => holder.stdin.end());
  await once(holder.stdout, 'data');

  const run = spawn('bash', ['scripts/dev.sh', 'check'], {
    cwd: dir,
    env: {
      ...process.env,
      // CI repeats a failed check with the other stack chosen.
      THROW_STACK: 'development',
      THROW_TEST_SLOTS: '1',
      THROW_WORKTREE_ENV: join(dir, '.env.worktree'),
      DEV_TURN_DIR: turnDir,
      DEV_RUN_MEMORY_MB: '0',
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  t.after(() => run.kill());
  let output = '';
  for await (const chunk of run.stdout) {
    output += chunk;
    if (/Waiting for a free dev test slot/.test(output)) holder.stdin.end();
    else assert.doesNotMatch(output, /admitted/);
  }
  assert.match(output, /Waiting for a free dev test slot.*admitted/s);
});

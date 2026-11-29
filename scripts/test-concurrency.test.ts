import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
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

for (const slots of [1, 2]) {
  test(`dev.sh admits ${slots} concurrent worktrees and reuses a released slot`, async (t) => {
    if (spawnSync('flock', ['--version']).error) return t.skip('requires flock');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'throw-test-slots-')));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args]);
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
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    // Stand in for compose exec. Stdin lets the test release a particular holder.
    writeFileSync(join(bin, 'docker'), '#!/bin/sh\necho admitted\nread -r finish\n', {
      mode: 0o755,
    });

    function run(index: number) {
      const tree = join(dir, `tree-${index}`);
      git('worktree', 'add', '-q', '--detach', tree);
      mkdirSync(join(tree, 'scripts'));
      for (const name of ['dev.sh', 'worktree-processes.sh']) {
        copyFileSync(join(import.meta.dirname, name), join(tree, 'scripts', name));
      }
      writeFileSync(join(tree, '.env.worktree'), '');
      const child = spawn('bash', ['scripts/dev.sh', 'check'], {
        cwd: tree,
        detached: true,
        env: {
          ...process.env,
          THROW_WORKTREE_ENV: join(tree, '.env.worktree'),
          THROW_TEST_SLOTS: String(slots),
          PATH: `${bin}:${process.env.PATH}`,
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

    const holders = [];
    for (let i = 0; i < slots; i++) {
      const holder = run(i);
      await holder.waitFor('admitted');
      holders.push(holder);
    }
    const waiting = run(slots);
    await waiting.waitFor(`Slot ${slots}: check in`);
    assert.doesNotMatch(waiting.output(), /admitted/);
    for (let i = 0; i < slots; i++) assert.ok(waiting.output().includes(join(dir, `tree-${i}`)));
    const holder = holders.pop();
    assert.ok(holder);
    if (slots === 2) await holder.interrupt();
    else await holder.release();
    await waiting.waitFor('admitted');
    await waiting.release();
    for (const holder of holders) await holder.release();
  });
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changeScope, docsOnly } from './change-scope.ts';

test('a change confined to documentation does not need E2E', () => {
  for (const paths of [
    ['README.md'],
    ['AGENTS.md', 'docs/ci.md', 'docs/decisions/0001-stack.md'],
    ['docs/screenshots/desktop-board.png'],
    ['.claude/rules/motion.md', 'AGENTS.md'],
    ['.github/pull_request_template.md', 'LICENSE', '.gitignore', 'cubic.yaml'],
  ]) {
    assert.equal(docsOnly(paths), true, paths.join(', '));
  }
});

test('anything the app, its image, its tests or CI reads needs E2E', () => {
  for (const path of [
    'apps/web/src/routes/index.tsx',
    'apps/web/README.md',
    'e2e/fixtures/keep/note.md',
    'packages/shared/src/protocol.ts',
    'scripts/dev.sh',
    'scripts/change-scope.ts',
    '.github/workflows/ci.yml',
    '.github/workflows/ai-review.yml',
    'branding/throw-icon-master.svg',
    'Dockerfile',
    'docker-compose.dev.yml',
    '.env.example',
    'package.json',
    'pnpm-lock.yaml',
    'docs',
    '.claude/settings.json',
    'apps/web/.claude/rules/motion.md',
    'docsite/index.ts',
    'LICENSE.txt',
    // Git quotes a path with unusual characters, which must not pass as documentation.
    '"docs/caf\\303\\251.md"',
  ]) {
    assert.equal(docsOnly([path]), false, path);
    assert.equal(docsOnly(['docs/ci.md', path]), false, `docs/ci.md, ${path}`);
  }
});

function modified(...paths: string[]) {
  return paths.map((path) => `M\0${path}\0`).join('');
}

const web = 'apps/web/src/page.tsx';
const server = 'apps/server/src/app.ts';
const native = 'apps/web/android/app/src/main/AndroidManifest.xml';
const spec = 'e2e/tasks.spec.ts';

test('PR scopes include the entire diff and preserve mixed-in API spec changes', () => {
  for (const [scope, paths] of [
    ['docs', ['README.md']],
    ['native', [native]],
    ['web', [web, 'docs/ci.md']],
    ['web', [web, spec]],
    ['server', [server, spec]],
    ['specs', ['AGENTS.md', spec]],
    ['full', [server, web]],
    ['full', [web, native]],
    ['full', [spec, native]],
  ] as const) {
    const diff = modified(...paths);
    const plan = changeScope(diff, 'pull_request', false);
    assert.equal(plan.scope, scope);
    assert.deepEqual(plan.specs, scope === 'full' ? [] : paths.filter((p) => p === spec));
    assert.equal(changeScope(diff, 'pull_request', true).scope, 'full');
    assert.equal(changeScope(diff, 'push', false).scope, scope === 'docs' ? 'docs' : 'full');
    for (const event of ['workflow_dispatch', 'workflow_call', 'merge_group', '']) {
      assert.equal(changeScope(diff, event, false).scope, 'full');
    }
  }
});

test('select only ordinary added or modified specs, including every changed file', () => {
  assert.deepEqual(
    changeScope(`${modified(spec)}A\0e2e/new-case.spec.ts\0`, 'pull_request', false),
    {
      scope: 'specs',
      specs: [spec, 'e2e/new-case.spec.ts'],
    },
  );
});

test('missing, malformed, deleted, renamed or unknown inputs fall back to full CI', () => {
  for (const diff of [
    '',
    'M\0',
    'M\0\0',
    'M\0README.md',
    'M\0docs/a\nb\0',
    `D\0${spec}\0`,
    `D\0${spec}\0A\0e2e/new.spec.ts\0`,
    `T\0${web}\0`,
    ...[
      'e2e/helpers.ts',
      'e2e/a.*.spec.ts',
      'e2e/a b.spec.ts',
      'e2e/fixture.json',
      'packages/shared/src/index.ts',
      'apps/web/package.json',
      'apps/web/src/package.json',
      'apps/server/src/unknown.data',
      'apps/server/vitest.config.ts',
      'apps/web/android/build.gradle',
      'pnpm-lock.yaml',
      'tsconfig.base.json',
      'scripts/dev.sh',
      'playwright.config.ts',
      'Dockerfile',
      '.github/workflows/ci.yml',
      'new-app/src/index.ts',
    ].map((path) => modified(spec, path)),
  ]) {
    assert.deepEqual(changeScope(diff, 'pull_request', false), { scope: 'full', specs: [] }, diff);
  }
});

test('the checkout reports its tree and only a single squash is eligible for PR reuse', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-scope-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('commit', '-qm', 'base', '--allow-empty');
  const parent = git('rev-parse', 'HEAD');
  mkdirSync(join(cwd, 'e2e'));
  writeFileSync(join(cwd, spec), '');
  git('add', spec);
  git('commit', '-qm', 'new spec');
  const tree = git('rev-parse', 'HEAD^{tree}');
  function plan(event: string, before = parent) {
    const output = join(cwd, 'output');
    writeFileSync(output, '');
    execFileSync(process.execPath, [new URL('./change-scope.ts', import.meta.url).pathname], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        GITHUB_EVENT_NAME: event,
        BEFORE: before,
      },
    });
    return Object.fromEntries(
      readFileSync(output, 'utf8')
        .trim()
        .split('\n')
        .map((line) => line.split('=')),
    );
  }
  assert.deepEqual(plan('pull_request'), {
    scope: 'specs',
    expected: 'specs',
    specs: spec,
    parent,
    tree,
    single_push: 'false',
  });
  assert.deepEqual(plan('push'), {
    scope: 'full',
    expected: 'specs',
    specs: '',
    parent,
    tree,
    single_push: 'true',
  });
  assert.equal(plan('push', 'a'.repeat(40)).single_push, 'false');
  assert.equal(plan('workflow_dispatch').single_push, 'false');

  // The PR was opened against parent, then main advanced before the label event.
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-qb', 'advanced', parent);
  git('commit', '-qm', 'intervening change', '--allow-empty');
  const advanced = git('rev-parse', 'HEAD');
  git('merge', '-q', '--no-edit', head);
  const tested = plan('pull_request');
  assert.equal(tested.parent, advanced);
  assert.equal(tested.scope, 'specs');
  assert.notEqual(tested.parent, parent);
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.ok(workflow.includes('parent: ${{ steps.scope.outputs.parent }}'));
  assert.ok(workflow.includes('on ${{ needs.reuse.outputs.parent }} with tree'));
  assert.ok(workflow.includes('BASE: ${{ needs.reuse.outputs.parent }}'));
  assert.doesNotMatch(workflow, /github\.event\.pull_request\.base\.sha/);
});

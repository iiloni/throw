import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');

// The pattern exactly as worktree.sh builds it, appended lines included.
const disposable = execFileSync(
  'bash',
  ['-c', 'eval "$(grep -E "^DISPOSABLE\\+?=" scripts/worktree.sh)"; printf %s "$DISPOSABLE"'],
  { cwd: root, encoding: 'utf8' },
);

// The ignored paths remove_worktree would refuse, read the way it reads them.
function unexpectedIgnored(files: string[]): string[] {
  const repo = mkdtempSync(join(tmpdir(), 'throw-worktree-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    for (const ignore of [
      '.gitignore',
      'apps/web/android/.gitignore',
      'apps/web/android/app/.gitignore',
    ]) {
      mkdirSync(dirname(join(repo, ignore)), { recursive: true });
      copyFileSync(join(root, ignore), join(repo, ignore));
    }
    for (const file of files) {
      mkdirSync(dirname(join(repo, file)), { recursive: true });
      writeFileSync(join(repo, file), '');
    }
    const status = execFileSync(
      'git',
      [
        '-c',
        'core.quotePath=false',
        'status',
        '--porcelain',
        '--ignored',
        '--untracked-files=all',
        '-z',
      ],
      { cwd: repo, encoding: 'utf8' },
    );
    const ignored = status
      .split('\0')
      .filter((line) => line.startsWith('!! '))
      .map((line) => line.slice(3));
    const pattern = new RegExp(`^\\.env\\.worktree$|${disposable}`);
    return ignored.filter((path) => !pattern.test(path));
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
}

test('what the server notes beside its backups does not block it, and a backup does', () => {
  const backup = '.backups/throw-backup-2026-12-25_10-00-00-manual.zip';
  const notes = ['.backups/schedule.json', '.backups/update.json', '.backups/.last-version'];
  assert.deepEqual(unexpectedIgnored([...notes, backup]), [backup]);
});

test('Gradle and cap sync output does not block removing a worktree', () => {
  assert.deepEqual(
    unexpectedIgnored([
      'apps/web/android/.gradle/8.14/checksums/checksums.lock',
      'apps/web/android/build/reports/problems/problems-report.html',
      'apps/web/android/app/build/outputs/apk/dev/debug/app-dev-debug.apk',
      'apps/web/android/app/src/main/assets/public/index.html',
      'apps/web/android/app/src/main/assets/capacitor.config.json',
      'apps/web/android/app/src/main/assets/capacitor.plugins.json',
      'apps/web/android/app/src/main/res/xml/config.xml',
      'apps/web/android/capacitor-cordova-android-plugins/build.gradle',
      'apps/web/node_modules/react/index.js',
      'apps/web/dist/index.html',
      '.env.worktree',
    ]),
    [],
  );
});

test('what a killed `dev.sh e2e-production` left does not block it, as `destroy` cleans that up', () => {
  assert.deepEqual(unexpectedIgnored(['.e2e/env', '.e2e/cert.pem', '.e2e/key.pem']), []);
});

test('local Android config and signing keys still block removing a worktree', () => {
  const protectedFiles = [
    'apps/web/android/local.properties',
    'apps/web/android/release.keystore',
    'apps/web/android/app/upload.jks',
    'apps/web/android/.idea/workspace.xml',
  ];
  assert.deepEqual(unexpectedIgnored(protectedFiles).sort(), protectedFiles.sort());
});

test('remove-all goes on past the worktrees and branches it refuses to remove', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'throw-worktrees-')));
  try {
    const primary = join(base, 'throw');
    mkdirSync(join(primary, 'scripts'), { recursive: true });
    for (const script of ['worktree.sh', 'worktree-processes.sh'])
      copyFileSync(join(root, 'scripts', script), join(primary, 'scripts', script));
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
        cwd,
        encoding: 'utf8',
      });
    git(primary, 'init', '-q', '-b', 'main');
    git(primary, 'add', '.');
    git(primary, 'commit', '-q', '-m', 'init');
    const [dirty, unmerged, clean] = ['a-dirty', 'b-unmerged', 'c-clean'].map((name) => {
      const path = join(base, name);
      git(primary, 'worktree', 'add', '-q', path);
      return path;
    }) as [string, string, string];
    writeFileSync(join(dirty, 'unsaved'), 'work');
    git(unmerged, 'commit', '-q', '--allow-empty', '-m', 'not in main');

    const { status, stderr } = spawnSync(
      'bash',
      [join(primary, 'scripts/worktree.sh'), 'remove-all', '-y', '--delete-branch'],
      { cwd: primary, encoding: 'utf8' },
    );
    assert.equal(status, 1);
    assert.ok(stderr.endsWith(`Not removed:\n  ${dirty}\n`), stderr);
    assert.ok(existsSync(join(dirty, 'unsaved')));
    assert.ok(!existsSync(unmerged));
    assert.ok(!existsSync(clean));
    // An unmerged branch holds commits that are nowhere else, so it stays.
    const branches = git(primary, 'branch', '--format=%(refname:short)').trim().split('\n');
    assert.deepEqual(branches.sort(), ['a-dirty', 'b-unmerged', 'main']);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

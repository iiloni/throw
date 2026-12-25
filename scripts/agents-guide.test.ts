import assert from 'node:assert/strict';
import {
  globSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// Every agent session loads AGENTS.md whole, so it stays short. This is a script test because
// `pnpm check` and every scope of scripts/ci-check.sh run those, and ci-check.sh itself is shared
// with the other apps.
const MAX_LINES = 200;
const MAX_BYTES = 16 * 1024;

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const guidePath = join(root, 'AGENTS.md');
const rulesPath = join(root, 'docs/rules');

function assertShort(path: string) {
  const text = readFileSync(path, 'utf8');
  const lines = text.replace(/\n$/, '').split('\n').length;
  const bytes = Buffer.byteLength(text);
  assert.ok(
    lines <= MAX_LINES && bytes <= MAX_BYTES,
    `AGENTS.md has ${lines} lines and ${bytes} bytes; the limit is ${MAX_LINES} lines and ` +
      `${MAX_BYTES} bytes. It holds only rules for every task. Move a rule for one area to ` +
      `docs/rules/<area>.md, a feature's description to docs/code/, and a procedure to its ` +
      `page in docs/ (docs/ci.md, docs/ai-reviews.md).`,
  );
}

test('AGENTS.md stays short', () => assertShort(guidePath));

test('a guide over either limit fails and says where the text goes', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agents-guide-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'AGENTS.md');
  const help = /docs\/rules\/<area>\.md.*docs\/code\//;
  writeFileSync(path, 'x\n'.repeat(MAX_LINES));
  assertShort(path);
  writeFileSync(path, 'x\n'.repeat(MAX_LINES + 1));
  assert.throws(() => assertShort(path), help);
  writeFileSync(path, 'é'.repeat(MAX_BYTES / 2 + 1));
  assert.throws(() => assertShort(path), help);
});

// Every agent finds the rules through the guide's table, whose third column names rules and
// fourth code maps.
test('AGENTS.md lists every rules file, and each file it lists exists', () => {
  const guide = readFileSync(guidePath, 'utf8');
  const section = guide.split('## Rules for one area')[1].split('\n## ')[0];
  const rows = section
    .split('\n')
    .filter((line) => line.startsWith('| ') && !/^\| (Area|---)/.test(line));
  const names = (column: number) =>
    rows.flatMap((row) =>
      [...row.split('|')[column].matchAll(/`(.+?)`/g)].map((match) => match[1]),
    );
  assert.deepEqual(names(3).sort(), readdirSync(rulesPath).sort());
  const maps = readdirSync(join(root, 'docs/code'));
  for (const map of names(4)) assert.ok(maps.includes(map), `docs/code/${map} does not exist.`);
});

// Claude loads the rules by itself through this link. A copy in its place would drift.
test('.claude/rules is a link to docs/rules', () => {
  assert.equal(readlinkSync(join(root, '.claude/rules')), '../docs/rules');
});

// A path that matches nothing never loads its file, and nothing else would say so.
test('every rules file has paths that match', () => {
  for (const file of readdirSync(rulesPath)) {
    const text = readFileSync(join(rulesPath, file), 'utf8');
    const paths = text.match(/^---\npaths:\n((?: {2}- "[^"\n]+"\n)+)---\n/)?.[1];
    assert.ok(paths, `docs/rules/${file} must open with paths, each as \`  - "glob"\`.`);
    for (const [, glob] of paths.matchAll(/"(.+)"/g)) {
      const matches = globSync(glob, { cwd: root, exclude: ['**/node_modules'] });
      assert.ok(
        matches.some((match) => statSync(join(root, match)).isFile()),
        `${glob} in docs/rules/${file} matches no file.`,
      );
    }
  }
});

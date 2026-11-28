import { describe, expect, it, vi } from 'vitest';
import { GithubApiError, type ReleaseRange } from './api';
import { type MergedPull, planBindings } from './releasePlan';

const sha = (n: number) => n.toString(16).padStart(40, '0');
const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const release = (tagName: string, published: number) => ({
  id: `id-${tagName}`,
  tagName,
  publishedAt: day(published),
});
const pull = (number: number, merged: number, extra: Partial<MergedPull> = {}): MergedPull => ({
  taskId: `task-${number}`,
  number,
  sha: sha(number),
  mergedAt: day(merged),
  ...extra,
});
const commits = (...numbers: number[]): ReleaseRange => ({
  shas: new Set(numbers.map(sha)),
  subjects: [],
  complete: true,
});
const releases = [release('v1', 10), release('v2', 20), release('v3', 30)];

function plan(
  pulls: MergedPull[],
  ranges: Record<string, ReleaseRange | null> = {},
  contained: (tag: string, commit: string) => boolean | null = () => null,
  after: Date | null = null,
) {
  const range = vi.fn(async (base: string, head: string) => ranges[`${base}...${head}`] ?? null);
  const contains = vi.fn(async (tag: string, commit: string) => contained(tag, commit));
  return planBindings({
    releases,
    pulls,
    projectKey: 'THR',
    after,
    github: { range, contains },
  }).then(({ plan: bindings, limited }) => ({
    range,
    contains,
    limited,
    bound: Object.fromEntries(
      bindings.map((b) => [
        b.taskId.replace('task-', ''),
        `${b.releaseId.slice(3)} ${b.matchedBy}`,
      ]),
    ),
  }));
}

describe('planBindings', () => {
  it('finds the earliest release by what each added, not by dates', async () => {
    const { bound, range, contains } = await plan(
      // 2 merged before v2 came out, but only v3 was cut with it.
      [pull(1, 12), pull(2, 19), pull(3, 22), pull(4, 25)],
      { 'v1...v2': commits(1), 'v2...v3': commits(2, 3) },
    );
    expect(bound).toEqual({ 1: 'v2 ancestry', 2: 'v3 ancestry', 3: 'v3 ancestry' });
    expect(range.mock.calls).toEqual([
      ['v1', 'v2'],
      ['v2', 'v3'],
    ]);
    expect(contains).not.toHaveBeenCalled();
  });

  it('reads task keys in commit subjects, for this project’s key alone', async () => {
    const { bound } = await plan([pull(1, 12), pull(2, 12)], {
      'v1...v2': { ...commits(), subjects: ['fix: one (thr-1)', 'fix: other (OPS-2)'] },
    });
    expect(bound).toEqual({ 1: 'v2 ancestry' });
  });

  it('checks commits in the first release, and goes by its time when that fails', async () => {
    const { bound, contains, range } = await plan(
      [pull(1, 1), pull(2, 2), pull(3, 3, { sha: null })],
      { 'v1...v2': commits(), 'v2...v3': commits(2) },
      (_tag, commit) => (commit === sha(1) ? true : commit === sha(2) ? false : null),
    );
    expect(bound).toEqual({ 1: 'v1 ancestry', 2: 'v3 ancestry', 3: 'v1 window' });
    expect(contains.mock.calls).toEqual([
      ['v1', sha(2)],
      ['v1', sha(1)],
    ]);
    expect(range).toHaveBeenCalledTimes(2);
  });

  it('trusts only what a cut short range lists, and checks the rest', async () => {
    const { bound } = await plan(
      [pull(1, 12), pull(2, 13), pull(3, 14)],
      { 'v1...v2': { ...commits(1), complete: false }, 'v2...v3': commits(3) },
      (tag, commit) => tag === 'v2' && commit === sha(2),
    );
    expect(bound).toEqual({ 1: 'v2 ancestry', 2: 'v2 ancestry', 3: 'v3 ancestry' });
  });

  it('uses publication windows when GitHub answers nothing, without asking for every commit', async () => {
    const pulls = Array.from({ length: 8 }, (_, i) => pull(i + 1, 12));
    const { bound, contains } = await plan([...pulls, pull(20, 22), pull(21, 31)]);
    expect(bound).toMatchObject({ 1: 'v2 window', 8: 'v2 window', 20: 'v3 window' });
    expect(bound).not.toHaveProperty('21');
    expect(contains.mock.calls.filter(([tag]) => tag === 'v2')).toHaveLength(3);
  });

  it('limits how many commits it checks, starting from the latest merges', async () => {
    const pulls = Array.from({ length: 70 }, (_, i) =>
      pull(i + 1, 1, { mergedAt: new Date(+day(1) + i) }),
    );
    const { bound, contains } = await plan(pulls, {}, () => true);
    expect(contains).toHaveBeenCalledTimes(60);
    expect(contains.mock.calls[0]).toEqual(['v1', sha(70)]);
    expect(bound[70]).toBe('v1 ancestry');
    expect(bound[1]).toBe('v1 window');
  });

  it('stops at a rate limit, keeping what it paired and guessing nothing', async () => {
    const limit = new GithubApiError('Limited', 429, 30);
    const { bound, limited, range } = await plan(
      [pull(1, 3), pull(2, 2), pull(3, 12)],
      { 'v1...v2': commits(3) },
      (_tag, commit) => {
        if (commit === sha(1)) return true;
        throw limit;
      },
    );
    expect(bound).toEqual({ 1: 'v1 ancestry' });
    expect(limited).toBe(limit);
    expect(range).not.toHaveBeenCalled();
    const other = new TypeError('a bug');
    await expect(
      plan([pull(1, 3)], {}, () => {
        throw other;
      }),
    ).rejects.toBe(other);
  });

  it('checks a commit once for all its tasks and binds a task once', async () => {
    const { bound, contains } = await plan(
      [
        pull(1, 2),
        pull(2, 2, { sha: sha(1) }),
        // A second pull request of task 1, in a later release.
        pull(1, 12, { sha: sha(9) }),
      ],
      { 'v1...v2': commits(9) },
      () => true,
    );
    expect(bound).toEqual({ 1: 'v1 ancestry', 2: 'v1 ancestry' });
    expect(contains).toHaveBeenCalledTimes(1);
  });

  it('leaves out history before the oldest release it knows of', async () => {
    const { bound, contains } = await plan(
      [pull(1, 5), pull(2, 12)],
      { 'v1...v2': { ...commits(2), complete: false } },
      () => true,
      day(10),
    );
    expect(bound).toEqual({ 2: 'v2 ancestry' });
    expect(contains).not.toHaveBeenCalled();
  });

  it('asks GitHub nothing when no task waits for a release', async () => {
    const { range, contains } = await plan([pull(1, 31)]);
    expect(range).not.toHaveBeenCalled();
    expect(contains).not.toHaveBeenCalled();
  });
});

import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { TaskGithubLink } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  link: vi.fn(),
  unlink: vi.fn(),
  connection: vi.fn(),
  items: vi.fn(),
  awaited: [] as number[],
}));
vi.mock('./api', async (original) => ({
  ...(await original<typeof import('./api')>()),
  api: {
    linkGithub: fake.link,
    unlinkGithub: fake.unlink,
    githubConnection: fake.connection,
    githubItems: fake.items,
  },
}));
vi.mock('./collections', () => ({
  awaitGithubLinksTxid: async (txid: number) => {
    fake.awaited.push(txid);
    return true;
  },
}));

const { ApiError } = await import('./api');
const { updateSyncStatus } = await import('./syncStatus');
const {
  compareGithubLinks,
  GithubLinkError,
  githubChecksText,
  githubItemMatches,
  githubItemQuestion,
  githubLinkLabel,
  githubTone,
  linkGithub,
  pastedGithubItems,
  pullRequestsByTask,
  sortGithubLinks,
  unlinkGithub,
  useGithubItems,
  useGithubRepositories,
  useShownGithubLinks,
  resetGithubRepositories,
} = await import('./githubLinks');
const { CompatibilityError } = await import('./compatibility');

let next = 0;
function link(extra: Partial<TaskGithubLink> = {}): TaskGithubLink {
  next += 1;
  return {
    id: `0199a0a0-0000-7000-8000-${String(next).padStart(12, '0')}`,
    workspaceId: 'w',
    projectId: 'p',
    taskId: 't1',
    repo: 'org/repo',
    kind: 'pr',
    number: next,
    url: `https://github.com/org/repo/pull/${next}`,
    title: `Item ${next}`,
    state: 'open',
    reviewDecision: null,
    checksSummary: null,
    branch: null,
    mergeCommitSha: null,
    mergedAt: null,
    createdAt: '2026-11-20T00:00:00.000Z',
    updatedAt: '2026-11-20T00:00:00.000Z',
    ...extra,
  };
}
const checks = (state: 'passing' | 'failing' | 'pending', failed = 0, pending = 0, passed = 0) => ({
  state,
  failed,
  pending,
  passed,
});

afterEach(() => {
  // Unmounted first, so forgetting the repositories asks no mounted hook to ask again.
  cleanup();
  vi.clearAllMocks();
  fake.awaited = [];
  resetGithubRepositories();
});

describe('GitHub link wording', () => {
  it('tints by state as GitHub does, and a failing open pull request red', () => {
    expect(githubTone(link())).toBe('green');
    expect(githubTone(link({ state: 'draft' }))).toBe('gray');
    expect(githubTone(link({ state: 'merged' }))).toBe('violet');
    expect(githubTone(link({ state: 'closed' }))).toBe('red');
    expect(githubTone(link({ kind: 'issue', state: 'closed' }))).toBe('violet');
    expect(githubTone(link({ checksSummary: checks('failing', 1) }))).toBe('red');
    expect(githubTone(link({ state: 'draft', checksSummary: checks('failing', 1) }))).toBe('red');
    // Finished work keeps its state's color whatever its last checks said.
    expect(githubTone(link({ state: 'merged', checksSummary: checks('failing', 1) }))).toBe(
      'violet',
    );
  });

  it('counts checks failures first, leaving out none', () => {
    expect(githubChecksText(checks('failing', 1, 0, 4))).toBe('1 failed, 4 passed');
    expect(githubChecksText(checks('pending', 0, 2, 1))).toBe('2 pending, 1 passed');
    expect(githubChecksText(checks('passing'))).toBe('No checks');
  });

  it('names a link with its review and checks, and an issue without them', () => {
    expect(
      githubLinkLabel(
        link({
          number: 9,
          title: 'Fix',
          reviewDecision: 'changes_requested',
          checksSummary: checks('pending', 0, 1, 2),
        }),
      ),
    ).toBe('Pull request org/repo#9: Fix, Open, Changes requested, checks 1 pending, 2 passed');
    expect(
      githubLinkLabel(
        link({
          kind: 'issue',
          number: 3,
          title: 'Bug',
          state: 'closed',
          reviewDecision: 'pending',
        }),
      ),
    ).toBe('Issue org/repo#3: Bug, Closed');
  });
});

describe('GitHub link order', () => {
  it('puts pull requests first, work in progress before finished, then the newest', () => {
    const merged = link({ state: 'merged', updatedAt: '2026-11-25T00:00:00.000Z' });
    const issue = link({ kind: 'issue' });
    const older = link({ updatedAt: '2026-11-19T00:00:00.000Z' });
    const draft = link({ state: 'draft' });
    const newer = link({ updatedAt: '2026-11-24T00:00:00.000Z' });
    expect(sortGithubLinks([merged, issue, older, draft, newer])).toEqual([
      newer,
      older,
      draft,
      merged,
      issue,
    ]);
    expect(compareGithubLinks(newer, newer)).toBe(0);
  });

  it('gives each task its pull requests only, sorted', () => {
    const closed = link({ state: 'closed' });
    const open = link();
    const other = link({ taskId: 't2' });
    const issue = link({ kind: 'issue' });
    const byTask = pullRequestsByTask([closed, issue, open, other]);
    expect(byTask.get('t1')).toEqual([open, closed]);
    expect(byTask.get('t2')).toEqual([other]);
    expect(byTask.has('t3')).toBe(false);
  });
});

describe('a pasted GitHub item', () => {
  const item = { repo: 'org/repo', kind: 'pr', number: 5, title: null, problem: null } as const;

  it('is none when the text names no pull request or issue', () => {
    for (const text of [
      '',
      'THR-12',
      'v1.2.3',
      '#0',
      '#12 and more',
      'https://github.com/org/repo',
      'https://github.com/org/repo/commit/5',
      'https://github.com/org/repo/issues/new',
      'https://github.com.evil/org/repo/pull/5',
    ])
      expect(pastedGithubItems(text, ['org/repo'], []), text).toEqual([]);
  });

  it('is offered from the connected repository, from any of its pages', () => {
    for (const text of [
      ' https://github.com/Org/Repo/pull/5 ',
      'https://github.com/org/repo/pull/5/files',
      'https://github.com/org/repo/pull/5?notification=1',
      'https://github.com/org/repo/pull/5#issuecomment-9',
    ])
      expect(pastedGithubItems(text, ['org/repo'], []), text).toEqual([
        { ...item, url: 'https://github.com/org/repo/pull/5' },
      ]);
  });

  it('says why it cannot be linked from another repository, or a second time', () => {
    const problem = (text: string, links: Parameters<typeof pastedGithubItems>[2]) =>
      pastedGithubItems(text, ['Org/Repo'], links)[0]?.problem;
    expect(problem('https://github.com/a/b/issues/1', [])).toBe('This project follows Org/Repo.');
    const linked = [{ repo: 'org/repo', kind: 'issue', number: 1 }] as const;
    expect(problem('https://github.com/org/repo/issues/1', linked)).toBe(
      'Already linked to this task.',
    );
    // The same number as a pull request is another item.
    expect(problem('https://github.com/org/repo/pull/1', linked)).toBeNull();
  });

  it('is either kind by number, until another link in the project knows which', () => {
    expect(pastedGithubItems('#5', ['org/repo'], []).map((row) => row.url)).toEqual([
      'https://github.com/org/repo/pull/5',
      'https://github.com/org/repo/issues/5',
    ]);
    const known = [
      link({ number: 5, kind: 'issue', title: 'Crash on start' }),
      link({ number: 6, title: 'org/repo#6' }),
    ];
    expect(pastedGithubItems(' #5 ', ['org/repo'], [], known)).toEqual([
      {
        ...item,
        kind: 'issue',
        url: 'https://github.com/org/repo/issues/5',
        title: 'Crash on start',
      },
    ]);
    // A placeholder title, until GitHub sends the real one, says nothing.
    expect(pastedGithubItems('#6', ['org/repo'], [], known)[0]?.title).toBeNull();
    expect(pastedGithubItems('#5', ['org/repo'], known, known)[0]?.problem).toBe(
      'Already linked to this task.',
    );
  });

  it('is offered from any repository the project follows, and explains the others', () => {
    const followed = ['org/repo', 'Team/App'];
    expect(pastedGithubItems('https://github.com/team/app/pull/3/files', followed, [])).toEqual([
      {
        repo: 'Team/App',
        kind: 'pr',
        number: 3,
        url: 'https://github.com/team/app/pull/3',
        title: null,
        problem: null,
      },
    ]);
    expect(pastedGithubItems('https://github.com/a/b/issues/1', followed, [])[0]?.problem).toBe(
      'This project follows org/repo and Team/App.',
    );
    expect(
      pastedGithubItems('https://github.com/a/b/issues/1', [...followed, 'x/y'], [])[0]?.problem,
    ).toBe('This project follows org/repo, Team/App and x/y.');
  });

  it('takes owner/repo#12 and repo#12 for repositories the project follows', () => {
    const followed = ['org/repo', 'team/app', 'fork/app'];
    const urls = (text: string) => pastedGithubItems(text, followed, []).map((row) => row.url);
    expect(urls('Org/Repo#7')).toEqual([
      'https://github.com/org/repo/pull/7',
      'https://github.com/org/repo/issues/7',
    ]);
    expect(urls('REPO#7')).toEqual(urls('org/repo#7'));
    // A name several owners share offers each of them.
    expect(urls('app#7')).toEqual([
      'https://github.com/team/app/pull/7',
      'https://github.com/team/app/issues/7',
      'https://github.com/fork/app/pull/7',
      'https://github.com/fork/app/issues/7',
    ]);
    expect(urls('team/app#7')).toHaveLength(2);
    // Nothing offered for a repository the project does not follow, so the picker explains.
    for (const text of ['other#7', 'someone/repo#7', 'org/repo#0']) expect(urls(text)).toEqual([]);
  });

  it('offers a number in every repository followed, known ones first', () => {
    const followed = ['org/repo', 'team/app'];
    expect(pastedGithubItems('#5', followed, []).map((row) => row.url)).toEqual([
      'https://github.com/org/repo/pull/5',
      'https://github.com/org/repo/issues/5',
      'https://github.com/team/app/pull/5',
      'https://github.com/team/app/issues/5',
    ]);
    const known = [link({ repo: 'team/app', number: 5, kind: 'issue', title: 'Crash' })];
    const rows = pastedGithubItems('#5', followed, known, known);
    expect(rows.map((row) => [row.url, row.title, row.problem])).toEqual([
      ['https://github.com/team/app/issues/5', 'Crash', 'Already linked to this task.'],
      ['https://github.com/org/repo/pull/5', null, null],
      ['https://github.com/org/repo/issues/5', null, null],
    ]);
  });
});

describe('linking and unlinking', () => {
  it('waits for the write to sync, and not for a no-op', async () => {
    fake.link.mockResolvedValueOnce({ txid: 12 });
    await linkGithub('t1', 'p', 'https://github.com/org/repo/pull/1');
    expect(fake.link).toHaveBeenCalledWith('t1', { url: 'https://github.com/org/repo/pull/1' });
    fake.unlink.mockResolvedValueOnce({ txid: null });
    await unlinkGithub('t1', 'l1');
    expect(fake.unlink).toHaveBeenCalledWith('t1', 'l1');
    expect(fake.awaited).toEqual([12]);
  });

  it('hides a link at once while it is removed, and shows it again when refused', async () => {
    const rows = [link(), link()];
    const hook = renderHook(() => useShownGithubLinks(rows));
    expect(hook.result.current).toBe(rows);
    let refuse: (error: unknown) => void = () => {};
    fake.unlink.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
    const removing = unlinkGithub('t1', rows[0]!.id);
    await waitFor(() => expect(hook.result.current).toEqual([rows[1]]));
    refuse(new ApiError(500, 'down'));
    await expect(removing).rejects.toThrow('The link could not be removed.');
    await waitFor(() => expect(hook.result.current).toEqual(rows));
  });

  it('words refusals for the picker and the pane', async () => {
    fake.link.mockRejectedValueOnce(new ApiError(409, 'conflict'));
    await expect(linkGithub('t1', 'p', 'x')).rejects.toThrow(
      new GithubLinkError('Only items from a repository this project follows can be linked.'),
    );
    fake.link.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await expect(linkGithub('t1', 'p', 'x')).rejects.toThrow(/Could not reach the server/);
    fake.unlink.mockRejectedValueOnce(new ApiError(404, 'missing'));
    await expect(unlinkGithub('t1', 'l1')).rejects.toThrow('This server has no GitHub links.');
  });
});

describe('the repositories followed', () => {
  it('are asked for once however many pickers want them', async () => {
    fake.connection.mockResolvedValueOnce({
      connection: { enabled: true, repository: 'org/repo' },
    });
    const first = renderHook(() => useGithubRepositories('p1'));
    const second = renderHook(() => useGithubRepositories('p1'));
    await waitFor(() => expect(first.result.current).toEqual(['org/repo']));
    expect(second.result.current).toBe(first.result.current);
    expect(fake.connection).toHaveBeenCalledTimes(1);
  });

  it('are those whose connection is on', async () => {
    fake.connection.mockResolvedValueOnce({
      connection: { enabled: true, repository: 'org/repo' },
      connections: [
        { enabled: true, repository: 'org/repo' },
        { enabled: false, repository: 'org/off' },
        { enabled: true, repository: 'team/app' },
      ],
    });
    const hook = renderHook(() => useGithubRepositories('p6'));
    await waitFor(() => expect(hook.result.current).toEqual(['org/repo', 'team/app']));
  });

  it('are none while the connection is off, or on a server without the integration', async () => {
    fake.connection.mockResolvedValueOnce({ connection: { enabled: false, repository: 'a/b' } });
    const off = renderHook(() => useGithubRepositories('p2'));
    fake.connection.mockRejectedValueOnce(new ApiError(404, 'Not found'));
    const older = renderHook(() => useGithubRepositories('p3'));
    await waitFor(() => expect(fake.connection).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve));
    expect(off.result.current).toEqual([]);
    expect(older.result.current).toEqual([]);
  });

  it('forget the one linking finds gone, and are asked for again', async () => {
    fake.connection.mockResolvedValueOnce({
      connection: { enabled: true, repository: 'org/repo' },
      connections: [
        { enabled: true, repository: 'org/repo' },
        { enabled: true, repository: 'team/app' },
      ],
    });
    const hook = renderHook(() => useGithubRepositories('p4'));
    await waitFor(() => expect(hook.result.current).toHaveLength(2));
    let answer: (value: unknown) => void = () => {};
    fake.connection.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fake.link.mockRejectedValueOnce(new ApiError(409, 'gone'));
    await expect(
      linkGithub('t1', 'p4', 'https://github.com/Team/App/pull/1'),
    ).rejects.toBeInstanceOf(GithubLinkError);
    await waitFor(() => expect(hook.result.current).toEqual(['org/repo']));
    expect(fake.connection).toHaveBeenCalledTimes(2);
    answer({ connection: null, connections: [] });
    await waitFor(() => expect(hook.result.current).toEqual([]));
  });

  it('are unknown while the device cannot ask, and asked for once it is back online', async () => {
    updateSyncStatus({ offline: true });
    const hook = renderHook(() => useGithubRepositories('p5'));
    expect(hook.result.current).toBeUndefined();
    expect(fake.connection).not.toHaveBeenCalled();
    fake.connection.mockResolvedValueOnce({ connection: null });
    act(() => updateSyncStatus({ offline: false }));
    await waitFor(() => expect(hook.result.current).toEqual([]));
  });
});

describe('finding pull requests and issues', () => {
  const answer = {
    items: [
      {
        repo: 'org/repo',
        kind: 'pr' as const,
        number: 4,
        url: 'https://github.com/org/repo/pull/4',
        title: 'Fix the crash',
        state: 'open' as const,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ],
    gaps: [],
  };

  it('asks for a number, an address’s number in its repository, or a search', () => {
    expect(githubItemQuestion('')).toBeNull();
    expect(githubItemQuestion(' #12 ')).toEqual({ mode: 'number', number: 12 });
    expect(githubItemQuestion('app#12')).toEqual({ mode: 'number', number: 12 });
    expect(githubItemQuestion('team/app#12')).toEqual({
      mode: 'number',
      number: 12,
      repo: 'team/app',
    });
    expect(githubItemQuestion('https://github.com/Team/App/issues/3#issuecomment-1')).toEqual({
      mode: 'number',
      number: 3,
      repo: 'team/app',
    });
    expect(githubItemQuestion('https://github.com/team/app/commit/abc')).toBeNull();
    expect(githubItemQuestion('crash on start')).toEqual({
      mode: 'search',
      text: 'crash on start',
    });
    expect(githubItemQuestion('x'.repeat(300))).toEqual({ mode: 'search', text: 'x'.repeat(200) });
  });

  it('filters by every word of the title, or the number', () => {
    const item = { title: 'Fix the crash on start', number: 123 };
    expect(githubItemMatches(item, 'crash fix')).toBe(true);
    expect(githubItemMatches(item, 'crash stop')).toBe(false);
    expect(githubItemMatches(item, '#12')).toBe(true);
    expect(githubItemMatches(item, ' ')).toBe(false);
  });

  it('asks once, keeps the answer and waits for typing to pause before searching', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fake.items.mockResolvedValue(answer);
      const recent = renderHook(() => useGithubItems('p1', { mode: 'recent' }));
      const again = renderHook(() => useGithubItems('p1', { mode: 'recent' }));
      expect(recent.result.current.status).toBe('loading');
      await waitFor(() => expect(recent.result.current).toMatchObject({ status: 'ready' }));
      expect(again.result.current.items).toEqual(answer.items);
      expect(fake.items).toHaveBeenCalledTimes(1);
      expect(fake.items).toHaveBeenCalledWith('p1', {}, expect.any(AbortSignal));

      const search = renderHook(({ text }) => useGithubItems('p1', { mode: 'search', text }), {
        initialProps: { text: 'cr' },
      });
      search.rerender({ text: 'crash' });
      await act(async () => vi.advanceTimersByTime(299));
      expect(fake.items).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTime(1));
      expect(fake.items).toHaveBeenLastCalledWith('p1', { q: 'crash' }, expect.any(AbortSignal));
      expect(fake.items).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(search.result.current.status).toBe('ready'));
      renderHook(() => useGithubItems('p1', { mode: 'number', number: 4, repo: 'org/repo' }));
      await waitFor(() =>
        expect(fake.items).toHaveBeenLastCalledWith(
          'p1',
          { number: 4, repo: 'org/repo' },
          expect.any(AbortSignal),
        ),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks again soon about a number GitHub had nothing for, rather than showing that answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fake.items.mockResolvedValue({ items: [], gaps: [] });
      const question = { mode: 'number', number: 43 } as const;
      const first = renderHook(() => useGithubItems('p6', question));
      await waitFor(() => expect(first.result.current.status).toBe('ready'));
      first.unmount();
      await act(async () => vi.advanceTimersByTime(5_000));
      fake.items.mockResolvedValue(answer);
      const later = renderHook(() => useGithubItems('p6', question));
      expect(later.result.current.status).toBe('loading');
      await waitFor(() => expect(later.result.current.items).toEqual(answer.items));
      expect(fake.items).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves an older server alone, says when GitHub could not be reached and asks nothing offline', async () => {
    fake.items.mockRejectedValueOnce(new ApiError(404, 'Not Found'));
    const older = renderHook(() => useGithubItems('p2', { mode: 'recent' }));
    await waitFor(() => expect(older.result.current.status).toBe('unsupported'));
    renderHook(() => useGithubItems('p2', { mode: 'number', number: 1 }));
    fake.items.mockRejectedValueOnce(new CompatibilityError('server-too-old'));
    const incompatible = renderHook(() => useGithubItems('p3', { mode: 'recent' }));
    await waitFor(() => expect(incompatible.result.current.status).toBe('unsupported'));
    expect(fake.items).toHaveBeenCalledTimes(2);

    fake.items.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const failing = renderHook(() => useGithubItems('p4', { mode: 'recent' }));
    await waitFor(() => expect(failing.result.current.status).toBe('failed'));

    updateSyncStatus({ offline: true });
    try {
      const offline = renderHook(() => useGithubItems('p5', { mode: 'recent' }));
      expect(offline.result.current.status).toBe('idle');
      expect(fake.items).toHaveBeenCalledTimes(3);
    } finally {
      updateSyncStatus({ offline: false });
    }
  });
});

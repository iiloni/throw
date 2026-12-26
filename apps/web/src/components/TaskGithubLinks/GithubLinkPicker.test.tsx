import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { GithubItem, GithubRelease, Task, TaskGithubLink } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GithubItemsQuestion, GithubItemsState } from '@/lib/githubLinks';
import { updateSyncStatus } from '@/lib/syncStatus';
import { GithubLinkPicker } from './GithubLinkPicker';

const fake = vi.hoisted(() => ({
  repositories: ['org/repo'] as readonly string[] | undefined,
  links: [] as TaskGithubLink[],
  releases: [] as GithubRelease[],
  bindings: [] as { taskId: string; releaseId: string }[],
  linkGithub: vi.fn(async () => {}),
  setRelease: vi.fn(async () => ({ bound: true, txid: null as number | null })),
  focusLinks: vi.fn(),
  // What GitHub answers each question with; a server older than search by default.
  items: (_question: GithubItemsQuestion): GithubItemsState => ({
    status: 'unsupported',
    items: [],
    gaps: [],
  }),
}));
vi.mock('@/lib/haptics', () => ({ haptics: { selection: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/TaskDetails/TaskTimeline', () => ({ focusLinks: fake.focusLinks }));
vi.mock('@/lib/collections', () => ({
  signedInUserId: null,
  useTaskGithubLinks: () => ({ links: fake.links, isLoading: false }),
  useTaskGithubLinksOf: (taskId: string) => ({
    links: fake.links.filter((link) => link.taskId === taskId),
    isLoading: false,
  }),
  useGithubReleases: () => ({ releases: fake.releases, isLoading: false }),
  useTaskGithubReleasesOf: () => ({ bindings: fake.bindings, isLoading: false }),
  awaitGithubLinksTxid: async () => true,
  awaitReleaseBindingsTxid: async () => true,
}));
vi.mock('@/lib/githubLinks', async (original) => ({
  ...(await original<typeof import('@/lib/githubLinks')>()),
  useGithubRepositories: () => fake.repositories,
  useGithubItems: (_projectId: string, question: GithubItemsQuestion | null) =>
    question ? fake.items(question) : { status: 'idle', items: [], gaps: [] },
  linkGithub: fake.linkGithub,
}));
vi.mock('@/lib/api', async (original) => ({
  ...(await original<typeof import('@/lib/api')>()),
  api: { setGithubReleaseBinding: fake.setRelease },
}));

// A task for each test: changes to a binding outlast the write a while (`releaseBindings.ts`).
let count = 0;
let task: Task;
function release(id: string, tagName: string, extra: Partial<GithubRelease> = {}): GithubRelease {
  return {
    id,
    workspaceId: 'w',
    projectId: 'p',
    repo: 'org/repo',
    tagName,
    name: null,
    url: `https://github.com/org/repo/releases/tag/${tagName}`,
    targetCommitish: null,
    source: 'release',
    isDraft: false,
    isPrerelease: false,
    publishedAt: '2026-11-01T12:00:00.000Z',
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z',
    ...extra,
  };
}

beforeEach(() => {
  count += 1;
  task = {
    id: `task-${count}`,
    workspaceId: 'w',
    projectId: 'p',
    number: 1,
    title: 'Ship it',
    description: null,
    descriptionVersion: null,
    statusId: 's',
    priority: 3,
    size: null,
    position: 'a0',
    parentId: null,
    primaryTagId: null,
    closedAt: null,
    deletedAt: null,
    createdAt: '2026-11-01T00:00:00.000Z',
  };
  fake.repositories = ['org/repo'];
  fake.links = [];
  fake.releases = [
    release('r1', 'v1.0.0', { name: 'First light' }),
    release('r2', 'v1.1.0-rc.1', {
      isPrerelease: true,
      publishedAt: '2026-11-05T12:00:00.000Z',
    }),
    release('r3', 'v1.2.0', { isDraft: true, publishedAt: null }),
    release('r4', 'nightly', { source: 'tag', publishedAt: '2026-10-01T12:00:00.000Z' }),
    release('r5', 'v9.0.0', { projectId: 'other' }),
  ];
  fake.bindings = [];
  fake.items = () => ({ status: 'unsupported', items: [], gaps: [] });
});
afterEach(() => {
  cleanup();
  updateSyncStatus({ offline: false });
  vi.clearAllMocks();
});

const field = () => screen.getByRole('combobox', { name: 'Find on GitHub' });
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const options = () => screen.queryAllByRole('option').map((option) => option.textContent);

describe('pull requests and issues', () => {
  it('links a pasted one of the connected repository and closes', async () => {
    const onPicked = vi.fn();
    render(<GithubLinkPicker task={task} onPicked={onPicked} />);
    type('https://github.com/Org/Repo/pull/5/files');
    const option = screen.getByRole('option', { name: /Link pull request #5/ });
    expect(options()).toHaveLength(1);
    expect(field().getAttribute('aria-activedescendant')).toBe(option.id);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).toHaveBeenCalledWith(
      task.id,
      'p',
      'https://github.com/org/repo/pull/5',
    );
    await waitFor(() => expect(onPicked).toHaveBeenCalled());
    expect(fake.focusLinks).toHaveBeenCalled();
  });

  it('offers both kinds of a bare number, picked with the arrows', async () => {
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('#12');
    expect(options()).toEqual(['Link pull request #12org/repo', 'Link issue #12org/repo']);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).toHaveBeenCalledWith(
      task.id,
      'p',
      'https://github.com/org/repo/issues/12',
    );
    await waitFor(() => expect(fake.focusLinks).toHaveBeenCalled());
  });

  it('explains another repository, an item already linked and other GitHub pages', () => {
    fake.links = [{ taskId: task.id, projectId: 'p', repo: 'org/repo', kind: 'pr', number: 5 }].map(
      (link) => ({ ...link, id: 'l1', title: 'Five' }) as TaskGithubLink,
    );
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('https://github.com/other/repo/pull/5');
    expect(screen.getByRole('option')).toBeDisabled();
    expect(screen.getByText('This project follows org/repo.')).toBeInTheDocument();
    type('#5');
    expect(options()).toEqual(['Link pull request #5FiveLinked']);
    expect(screen.getByRole('option')).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('option')).toBeDisabled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).not.toHaveBeenCalled();
    type('https://github.com/org/repo/commit/abc');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Only pull requests, issues and the releases of this project can be linked.',
    );
  });

  it('shows why a link failed and stays open', async () => {
    const { GithubLinkError } = await import('@/lib/githubLinks');
    fake.linkGithub.mockRejectedValueOnce(new GithubLinkError('Nope.'));
    const onPicked = vi.fn();
    render(<GithubLinkPicker task={task} onPicked={onPicked} />);
    type('https://github.com/org/repo/issues/9');
    fireEvent.click(screen.getByRole('option', { name: /Link issue #9/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nope.');
    expect(onPicked).not.toHaveBeenCalled();
  });

  it('says what to paste while the project has no releases', () => {
    fake.releases = [];
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(/from org\/repo, or its number/);
    expect(field()).toHaveAttribute('placeholder', 'Paste a pull request or issue, or #123');
  });
});

describe('a project following several repositories', () => {
  beforeEach(() => {
    fake.repositories = ['org/repo', 'team/app'];
  });

  it('offers a number in each, naming the repository, and links the one picked', async () => {
    fake.links = [
      {
        taskId: 'elsewhere',
        projectId: 'p',
        repo: 'team/app',
        kind: 'issue',
        number: 12,
        title: 'Crash on start',
      },
    ].map((link) => ({ ...link, id: 'l1' }) as TaskGithubLink);
    const onPicked = vi.fn();
    render(<GithubLinkPicker task={task} onPicked={onPicked} />);
    type('#12');
    // Known as an issue of team/app, it leads; org/repo has never seen it.
    expect(options()).toEqual([
      'Link issue #12team/app · Crash on start',
      'Link pull request #12org/repo',
      'Link issue #12org/repo',
    ]);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).toHaveBeenCalledWith(
      task.id,
      'p',
      'https://github.com/team/app/issues/12',
    );
    await waitFor(() => expect(onPicked).toHaveBeenCalled());
  });

  it('takes repo#12 and an address from either, and explains other repositories', () => {
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('app#3');
    expect(options()).toEqual(['Link pull request #3team/app', 'Link issue #3team/app']);
    type('https://github.com/team/app/pull/4');
    expect(options()).toEqual(['Link pull request #4team/app']);
    type('https://github.com/a/b/pull/4');
    expect(options()).toEqual(['Link pull request #4This project follows org/repo and team/app.']);
    type('other#3');
    expect(screen.getByRole('status')).toHaveTextContent(
      'This project follows org/repo and team/app.',
    );
    type('someone/app#3');
    expect(screen.getByRole('status')).toHaveTextContent(
      'This project follows org/repo and team/app.',
    );
  });

  it('says where to paste from, and names the repositories of releases', () => {
    fake.releases = [release('r1', 'v1.0.0'), release('r2', 'v2.0.0', { repo: 'team/app' })];
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByRole('option', { name: /v2\.0\.0/ })).toHaveTextContent(/app$/);
    expect(screen.getByRole('option', { name: /v1\.0\.0/ })).toHaveTextContent(/repo$/);
    cleanup();
    fake.releases = [];
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Paste the address of a pull request or issue from org/repo or team/app, or its number, such as #123 or repo#123.',
    );
  });
});

describe('releases', () => {
  it('lists the project’s own, newest first, with what each one is', () => {
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    const rows = screen.getAllByRole('option');
    expect(rows.map((row) => row.getAttribute('data-release-option'))).toEqual([
      'v1.1.0-rc.1',
      'v1.0.0',
      'nightly',
      'v1.2.0',
    ]);
    expect(rows[0]).toHaveTextContent('Pre-release');
    expect(rows[1]).toHaveTextContent('First light');
    expect(rows[2]).toHaveTextContent('Tag');
    expect(rows[3]).toHaveTextContent('Draft');
    type('first');
    expect(options()).toHaveLength(1);
    type('https://github.com/org/repo/releases/tag/nightly');
    expect(screen.getByRole('option')).toHaveAttribute('data-release-option', 'nightly');
    type('v7');
    expect(screen.getByRole('status')).toHaveTextContent('No releases match “v7”.');
  });

  it('offers the newest ones and any the task is bound to, and finds the rest', () => {
    fake.releases = Array.from({ length: 40 }, (_, index) =>
      release(`n${index}`, `v0.${index}`, {
        publishedAt: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
      }),
    );
    fake.bindings = [{ taskId: task.id, releaseId: 'n2' }];
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options()).toHaveLength(31);
    expect(screen.getAllByRole('option').at(-1)).toHaveAttribute('data-release-option', 'v0.2');
    type('v0.1 release');
    expect(options()).toEqual([]);
    type('0.7');
    expect(screen.getByRole('option')).toHaveAttribute('data-release-option', 'v0.7');
  });

  it('binds and unbinds at once, stays open and turns to the links', async () => {
    const onPicked = vi.fn();
    render(<GithubLinkPicker task={task} onPicked={onPicked} />);
    const row = () => screen.getByRole('option', { name: /v1\.0\.0/ });
    expect(row()).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(row());
    expect(row()).toHaveAttribute('aria-selected', 'true');
    expect(fake.focusLinks).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fake.setRelease).toHaveBeenLastCalledWith('p', 'r1', task.id, true));
    fireEvent.click(row());
    expect(row()).toHaveAttribute('aria-selected', 'false');
    await waitFor(() =>
      expect(fake.setRelease).toHaveBeenLastCalledWith('p', 'r1', task.id, false),
    );
    expect(onPicked).not.toHaveBeenCalled();
  });

  it('marks a bound release and puts it back when the server refuses', async () => {
    const { ApiError } = await import('@/lib/api');
    fake.bindings = [{ taskId: task.id, releaseId: 'r2' }];
    fake.setRelease.mockRejectedValueOnce(new ApiError(404, 'Task not found'));
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    const row = () => screen.getByRole('option', { name: /v1\.1\.0-rc\.1/ });
    expect(row()).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(row());
    expect(row()).toHaveAttribute('aria-selected', 'false');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This task or release can no longer be changed.',
    );
    expect(row()).toHaveAttribute('aria-selected', 'true');
  });
});

describe('without a connection', () => {
  it('takes releases only while the project is disconnected, and says why', async () => {
    fake.repositories = [];
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByText(/Connect the project to a repository/)).toBeInTheDocument();
    expect(field()).toHaveAttribute('placeholder', 'Search releases');
    type('https://github.com/org/repo/pull/5');
    expect(options()).toEqual([]);
    type('nightly');
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() => expect(fake.setRelease).toHaveBeenCalledWith('p', 'r4', task.id, true));
  });

  it('changes nothing offline, and can again once online', () => {
    updateSyncStatus({ offline: true });
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByText(/You are offline/)).toBeInTheDocument();
    for (const option of within(screen.getByRole('listbox')).getAllByRole('option'))
      expect(option).toBeDisabled();
    type('https://github.com/org/repo/pull/5');
    expect(options()).toEqual([]);
    act(() => updateSyncStatus({ offline: false }));
    expect(screen.getByRole('option', { name: /Link pull request #5/ })).toBeEnabled();
    expect(screen.queryByText(/You are offline/)).toBeNull();
  });
});

function item(number: number, title: string, extra: Partial<GithubItem> = {}): GithubItem {
  const kind = extra.kind ?? 'pr';
  const repo = extra.repo ?? 'org/repo';
  return {
    repo,
    kind,
    number,
    url: `https://github.com/${repo}/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
    title,
    state: 'open',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  };
}
const ready = (items: GithubItem[], gaps: GithubItemsState['gaps'] = []): GithubItemsState => ({
  status: 'ready',
  items,
  gaps,
});

describe('finding on GitHub', () => {
  const recent = [
    item(14, 'Crash on start', { kind: 'issue' }),
    item(12, 'Fix the crash', { state: 'draft' }),
    item(5, 'Speed up sync'),
    item(3, 'Old cleanup', { state: 'merged' }),
  ];

  it('opens on recent items above the releases, marking those already linked', async () => {
    fake.links = [
      { id: 'l1', taskId: task.id, projectId: 'p', repo: 'org/repo', kind: 'pr', number: 5 },
    ].map((link) => ({ ...link, title: 'Speed up sync' }) as TaskGithubLink);
    fake.items = (question) => (question.mode === 'recent' ? ready(recent) : ready([]));
    const onPicked = vi.fn();
    render(<GithubLinkPicker task={task} onPicked={onPicked} />);
    expect(screen.getByRole('heading')).toHaveTextContent('Recently updated');
    expect(options().slice(0, 4)).toEqual([
      'Crash on startIssue #14',
      'Fix the crashPull request #12',
      'Speed up syncPull request #5Linked',
      'Old cleanupPull request #3',
    ]);
    expect(screen.getByText('Releases')).toBeInTheDocument();
    expect(screen.getAllByRole('option')[4]).toHaveAttribute('data-release-option', 'v1.1.0-rc.1');
    expect(screen.getByRole('option', { name: /Speed up sync/ })).toBeDisabled();
    expect(field()).toHaveAttribute('placeholder', 'Search pull requests, issues and releases');
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).toHaveBeenCalledWith(
      task.id,
      'p',
      'https://github.com/org/repo/pull/12',
    );
    await waitFor(() => expect(onPicked).toHaveBeenCalled());
  });

  it('filters the loaded items at once, then adds what GitHub finds', () => {
    let found: GithubItemsState = { status: 'loading', items: [], gaps: [] };
    fake.items = (question) => (question.mode === 'recent' ? ready(recent) : found);
    const view = render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('crash');
    expect(screen.getByRole('heading')).toHaveTextContent('Matching on GitHub');
    expect(options()).toEqual(['Crash on startIssue #14', 'Fix the crashPull request #12']);
    found = ready([item(12, 'Fix the crash'), item(40, 'Crash reporter', { kind: 'issue' })]);
    view.rerender(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options()).toEqual([
      'Crash on startIssue #14',
      'Fix the crashPull request #12',
      'Crash reporterIssue #40',
    ]);
    found = ready([]);
    type('nothing like it');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Nothing on GitHub or in releases matches “nothing like it”.',
    );
  });

  it('shows the item a number names instead of offering both kinds', async () => {
    let answer: GithubItemsState = { status: 'loading', items: [], gaps: [] };
    fake.items = (question) => (question.mode === 'number' ? answer : ready([]));
    const view = render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('#40');
    expect(screen.getByRole('status')).toHaveTextContent('Looking for #40 on GitHub…');
    answer = ready([item(40, 'Crash reporter', { kind: 'issue', state: 'closed' })]);
    view.rerender(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options()).toEqual(['Crash reporterIssue #40']);
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(fake.linkGithub).toHaveBeenCalledWith(
      task.id,
      'p',
      'https://github.com/org/repo/issues/40',
    );
    await waitFor(() => expect(fake.focusLinks).toHaveBeenCalled());
    answer = ready([]);
    type('#41');
    expect(screen.getByRole('status')).toHaveTextContent('GitHub has no #41 in org/repo.');
    // Where GitHub could not say, both kinds are offered as before.
    answer = ready([], [{ repo: 'org/repo', reason: 'issues' }]);
    type('#42');
    expect(options()).toEqual(['Link pull request #42org/repo', 'Link issue #42org/repo']);
  });

  it('fills in a pasted address from GitHub, and keeps it while GitHub is asked', () => {
    let answer: GithubItemsState = { status: 'loading', items: [], gaps: [] };
    fake.items = (question) => (question.mode === 'number' ? answer : ready([]));
    const view = render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('https://github.com/org/repo/pull/12');
    expect(options()).toEqual(['Link pull request #12org/repo']);
    answer = ready([item(12, 'Fix the crash', { state: 'merged' })]);
    view.rerender(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options()).toEqual(['Fix the crashPull request #12']);
  });

  it('says when GitHub is not answering, and still takes a pasted address', () => {
    fake.items = () => ready([], [{ repo: 'org/repo', reason: 'limited' }]);
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(screen.getByText(/GitHub is not answering searches/)).toBeInTheDocument();
    expect(field()).toHaveAttribute('placeholder', 'Paste a PR or issue, or search releases');
    type('https://github.com/org/repo/issues/9');
    expect(options()).toEqual(['Link issue #9org/repo']);
  });

  it('says a search did not run rather than that nothing matches', () => {
    fake.items = (question) =>
      question.mode === 'recent'
        ? ready(recent)
        : ready([], [{ repo: 'org/repo', reason: 'limited' }]);
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    type('login bug');
    expect(screen.getByRole('status')).toHaveTextContent(
      'GitHub could not be searched just now, and no releases match. Paste an address or a number instead.',
    );
    // Without a token, search was never on offer, so only the releases are spoken of.
    fake.items = (question) =>
      ready([], question.mode === 'recent' ? [] : [{ repo: 'org/repo', reason: 'token' }]);
    type('login bugs');
    expect(screen.getByRole('status')).toHaveTextContent('No releases match “login bugs”.');
  });

  it('warns that GitHub is quiet only when no repository answered', () => {
    fake.repositories = ['org/repo', 'team/app'];
    fake.items = () => ready([item(2, 'Repo crash')], [{ repo: 'team/app', reason: 'limited' }]);
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options()[0]).toBe('Repo crashPull request #2 · org/repo');
    expect(screen.queryByText(/GitHub is not answering searches/)).not.toBeInTheDocument();
  });

  it('names each item’s repository when the project follows several', () => {
    fake.repositories = ['org/repo', 'team/app'];
    fake.items = (question) =>
      question.mode === 'recent'
        ? ready([item(3, 'App crash', { repo: 'team/app' }), item(2, 'Repo crash')])
        : ready([]);
    render(<GithubLinkPicker task={task} onPicked={vi.fn()} />);
    expect(options().slice(0, 2)).toEqual([
      'App crashPull request #3 · team/app',
      'Repo crashPull request #2 · org/repo',
    ]);
  });
});

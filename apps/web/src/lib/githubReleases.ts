import type { GithubRelease, TaskGithubLink, TaskGithubRelease } from '@throw/shared';
import { normalizeSearch } from './taskSearch';

/**
 * The releases and tags that shipped a task (ADR 0017, THR-126), as the task pane and the
 * board's release filter read them from the synced, read-only collections.
 */

type ReleaseState = Pick<GithubRelease, 'isDraft' | 'publishedAt'>;

/**
 * Whether a release counts as shipped, as the server's `unreleased` reads it: published and
 * not a draft. Published prereleases count; a tag whose release was deleted does not.
 */
export const releaseShipped = (release: ReleaseState) =>
  !release.isDraft && release.publishedAt !== null;

/**
 * The server's release order: newest publication first, unpublished ones (drafts, tags whose
 * release went away) after them, then by id, newest first.
 */
export function compareReleases(
  a: Pick<GithubRelease, 'id' | 'publishedAt'>,
  b: Pick<GithubRelease, 'id' | 'publishedAt'>,
) {
  const at = (release: Pick<GithubRelease, 'publishedAt'>) =>
    release.publishedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(release.publishedAt);
  return at(b) - at(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** A quiet word beside the tag for a release that is not an ordinary published one. */
export function releaseQualifier(
  release: Pick<GithubRelease, 'isDraft' | 'isPrerelease' | 'publishedAt' | 'source'>,
) {
  if (release.isDraft) return 'Draft';
  if (release.publishedAt === null) return 'Unpublished';
  if (release.isPrerelease) return 'Pre-release';
  if (release.source === 'tag') return 'Tag';
  return null;
}

/**
 * Short names for repositories told apart: the name alone where no other of them shares it,
 * else `owner/repo`. Keyed by the repository in lower case, as GitHub compares them.
 */
export function shortRepositoryNames(repositories: Iterable<string>): ReadonlyMap<string, string> {
  const spelled = new Map<string, string>();
  for (const repository of repositories)
    if (!spelled.has(repository.toLowerCase())) spelled.set(repository.toLowerCase(), repository);
  const name = (repository: string) => repository.slice(repository.indexOf('/') + 1);
  const sharing = new Map<string, number>();
  for (const key of spelled.keys()) sharing.set(name(key), (sharing.get(name(key)) ?? 0) + 1);
  return new Map(
    [...spelled].map(([key, repository]) => [
      key,
      sharing.get(name(key)) === 1 ? name(repository) : repository,
    ]),
  );
}

/** The short name of a release's repository, beside its tag. */
export type ReleaseRepoName = (repo: string) => string;

/**
 * How releases name their repository, or null when they need not: only where a project's
 * releases (and, in the link picker, the repositories it follows) span more than one
 * repository, since the same tag can then mean two releases. Projects tell themselves apart by
 * their icons, so releases of several projects from one repository each stay quiet.
 */
export function releaseRepoNames(
  releases: readonly Pick<GithubRelease, 'projectId' | 'repo'>[],
  followed: readonly string[] = [],
): ReleaseRepoName | null {
  const byProject = new Map<string, Set<string>>();
  for (const release of releases) {
    const repos =
      byProject.get(release.projectId) ?? new Set(followed.map((repo) => repo.toLowerCase()));
    repos.add(release.repo.toLowerCase());
    byProject.set(release.projectId, repos);
  }
  if (![...byProject.values()].some((repos) => repos.size > 1)) return null;
  const names = shortRepositoryNames([...releases.map((release) => release.repo), ...followed]);
  return (repo) => names.get(repo.toLowerCase()) ?? repo;
}

/** Whether a task has a pull request that merged, which is what the next release ships. */
export const hasMergedPull = (links: readonly Pick<TaskGithubLink, 'kind' | 'state'>[]) =>
  links.some((link) => link.kind === 'pr' && link.state === 'merged');

/**
 * A task's releases, newest first, and whether its merged work still waits for one: a merged
 * pull request and no binding to a shipped release, as MCP's `list_tasks` `unreleased` asks;
 * and how its releases name their repository, if they must (`releaseRepoNames`).
 */
export function taskReleases(
  taskId: string,
  releases: readonly GithubRelease[],
  bindings: readonly Pick<TaskGithubRelease, 'taskId' | 'releaseId'>[],
  links: readonly Pick<TaskGithubLink, 'taskId' | 'kind' | 'state'>[],
) {
  const bound = new Set(
    bindings.filter((binding) => binding.taskId === taskId).map((binding) => binding.releaseId),
  );
  const own = releases.filter((release) => bound.has(release.id)).sort(compareReleases);
  const merged = hasMergedPull(links.filter((link) => link.taskId === taskId));
  const projectId = own[0]?.projectId;
  return {
    releases: own,
    unreleased: merged && !own.some(releaseShipped),
    // Named as the project's releases are, wherever they are listed.
    repoName: releaseRepoNames(releases.filter((release) => release.projectId === projectId)),
  };
}

/** Releases offered before anything is typed; older ones are found by searching. */
export const RELEASES_OFFERED = 30;

/**
 * A project's releases and tags for its tasks to pick from, newest first. A search matches
 * every word against the tag, name and qualifier, or a pasted release address.
 */
export function pickableReleases(
  releases: readonly GithubRelease[],
  projectId: string,
  bound: ReadonlySet<string>,
  query = '',
) {
  const own = releases.filter((release) => release.projectId === projectId).sort(compareReleases);
  const text = normalizeSearch(query.trim());
  if (!text)
    return own.filter((release, index) => index < RELEASES_OFFERED || bound.has(release.id));
  const address = text.startsWith('https://');
  const words = text.split(/\s+/);
  return own.filter((release) => {
    if (address) return normalizeSearch(release.url) === text;
    const haystack = normalizeSearch(
      [release.tagName, release.name, releaseQualifier(release)].filter(Boolean).join(' '),
    );
    return words.every((word) => haystack.includes(word));
  });
}

export type BoardRelease = Pick<
  GithubRelease,
  | 'id'
  | 'projectId'
  | 'repo'
  | 'tagName'
  | 'name'
  | 'isDraft'
  | 'isPrerelease'
  | 'publishedAt'
  | 'source'
>;

/**
 * Which of a board's tasks its release filter can choose: each task's releases, and the tasks
 * whose merged work no shipped release holds yet. The releases listed are the board projects'
 * that hold at least one of its tasks, newest first. Undefined when there is nothing to choose
 * (no such release and no merged pull request), so the board hides the filter.
 */
export type BoardReleases = {
  releases: readonly BoardRelease[];
  byTask: ReadonlyMap<string, ReadonlySet<string>>;
  unreleased: ReadonlySet<string>;
};

export function boardReleases(
  taskIds: Iterable<string>,
  releases: readonly GithubRelease[],
  bindings: readonly Pick<TaskGithubRelease, 'taskId' | 'releaseId'>[],
  links: readonly Pick<TaskGithubLink, 'taskId' | 'kind' | 'state'>[],
): BoardReleases | undefined {
  const tasks = new Set(taskIds);
  const byId = new Map(releases.map((release) => [release.id, release]));
  const byTask = new Map<string, Set<string>>();
  const shipped = new Set<string>();
  for (const binding of bindings) {
    const release = byId.get(binding.releaseId);
    if (!release || !tasks.has(binding.taskId)) continue;
    const own = byTask.get(binding.taskId);
    if (own) own.add(release.id);
    else byTask.set(binding.taskId, new Set([release.id]));
    if (releaseShipped(release)) shipped.add(binding.taskId);
  }
  const unreleased = new Set<string>();
  for (const link of links)
    if (link.kind === 'pr' && link.state === 'merged' && tasks.has(link.taskId))
      if (!shipped.has(link.taskId)) unreleased.add(link.taskId);
  const used = new Set([...byTask.values()].flatMap((ids) => [...ids]));
  const listed = releases.filter((release) => used.has(release.id)).sort(compareReleases);
  if (listed.length === 0 && unreleased.size === 0) return undefined;
  return { releases: listed, byTask, unreleased };
}

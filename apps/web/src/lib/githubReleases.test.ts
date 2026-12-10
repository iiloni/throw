import { describe, expect, it } from 'vitest';
import { releaseRepoNames, shortRepositoryNames } from './githubReleases';

const release = (projectId: string, repo: string) => ({ projectId, repo });

describe('short repository names', () => {
  it('are the name alone unless another owner shares it', () => {
    expect(
      Object.fromEntries(shortRepositoryNames(['iiloni/throw', 'iiloni/catch', 'Fork/Catch'])),
    ).toEqual({
      'iiloni/throw': 'throw',
      'iiloni/catch': 'iiloni/catch',
      'fork/catch': 'Fork/Catch',
    });
    // The same repository spelled twice is one.
    expect(Object.fromEntries(shortRepositoryNames(['a/app', 'A/App']))).toEqual({
      'a/app': 'app',
    });
  });
});

describe('naming a release’s repository', () => {
  it('stays quiet while each project’s releases come from one repository', () => {
    expect(releaseRepoNames([])).toBeNull();
    expect(releaseRepoNames([release('p', 'a/web'), release('p', 'A/Web')])).toBeNull();
    // Projects tell themselves apart, on the workspace board, by their icons.
    expect(releaseRepoNames([release('p', 'a/web'), release('q', 'a/api')])).toBeNull();
  });

  it('names it shortly once a project’s releases span repositories', () => {
    const name = releaseRepoNames([
      release('p', 'a/web'),
      release('p', 'a/api'),
      release('q', 'b/api'),
    ]);
    expect(name?.('A/Web')).toBe('web');
    expect(name?.('a/api')).toBe('a/api');
    expect(name?.('b/api')).toBe('b/api');
  });

  it('counts the repositories the project follows, for the link picker', () => {
    expect(releaseRepoNames([release('p', 'a/web')], ['a/web'])).toBeNull();
    expect(releaseRepoNames([release('p', 'a/web')], ['a/web', 'a/api'])?.('a/web')).toBe('web');
    expect(releaseRepoNames([], ['a/web', 'a/api'])).toBeNull();
  });
});

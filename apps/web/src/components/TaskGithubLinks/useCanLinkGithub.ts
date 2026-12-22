import { useGithubReleases } from '@/lib/collections';
import { useGithubRepositories } from '@/lib/githubLinks';

/**
 * Whether a project's tasks have anything on GitHub to be linked to: the project follows a
 * repository whose connection is on, or has releases, which outlive its connections (ADR 0017).
 */
export function useCanLinkGithub(projectId: string) {
  const repositories = useGithubRepositories(projectId);
  const { releases } = useGithubReleases();
  return (
    (repositories?.length ?? 0) > 0 || releases.some((release) => release.projectId === projectId)
  );
}

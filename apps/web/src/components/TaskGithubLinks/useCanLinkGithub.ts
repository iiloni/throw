import { useGithubReleases } from '@/lib/collections';
import { useGithubRepository } from '@/lib/githubLinks';

/**
 * Whether a project's tasks have anything on GitHub to be linked to: the project is connected
 * to a repository, or has releases, which outlive its connection (ADR 0017).
 */
export function useCanLinkGithub(projectId: string) {
  const repository = useGithubRepository(projectId);
  const { releases } = useGithubReleases();
  return Boolean(repository) || releases.some((release) => release.projectId === projectId);
}

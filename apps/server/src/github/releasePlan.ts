import { GithubApiError, type ReleaseRange } from './api';
import { taskNumbers } from './linkEvents';

/** Checks of single commits one run makes, which a large first release could otherwise spend. */
const MAX_COMMIT_CHECKS = 60;
/** Unanswered checks of one tag, after which it is taken to be unreadable. */
const MAX_UNANSWERED = 3;

export type PlannedRelease = { id: string; tagName: string; publishedAt: Date };
export type MergedPull = {
  taskId: string;
  /** The task's number in the project, as commit subjects name it. */
  number: number;
  sha: string | null;
  mergedAt: Date;
};
export type PlannedBinding = {
  taskId: string;
  releaseId: string;
  matchedBy: 'ancestry' | 'window';
};

/**
 * Pairs each task with the earliest release holding one of its merged pull requests.
 * `releases` run from the oldest publication. Each is compared with the one before it, which
 * lists what it added in one request; the first release, and a comparison GitHub cut short or
 * refused, check commits one by one and otherwise go by publication times, as a delivery does.
 *
 * With `after`, history up to that time was not read, so nothing is paired there.
 *
 * GitHub's rate limit ends the walk with `limited`: a pairing by time would stand for good, and
 * a later run can ask. What was paired by then holds.
 */
export async function planBindings({
  releases,
  pulls,
  projectKey,
  after,
  github,
}: {
  releases: readonly PlannedRelease[];
  pulls: readonly MergedPull[];
  projectKey: string;
  after: Date | null;
  github: {
    range: (base: string, head: string) => Promise<ReleaseRange | null>;
    contains: (tag: string, sha: string) => Promise<boolean | null>;
  };
}): Promise<{ plan: PlannedBinding[]; limited: GithubApiError | null }> {
  const planned = new Map<string, PlannedBinding>();
  // The newest first: a limited number of checks goes to the merges nearest a publication,
  // where its time says the least.
  const known = pulls
    .filter((pull) => !after || pull.mergedAt > after)
    .sort((a, b) => +b.mergedAt - +a.mergedAt);
  let checks = 0;
  try {
    for (const [index, release] of releases.entries()) {
      if (after && release.publishedAt <= after) continue;
      const open = known.filter(
        (pull) => !planned.has(pull.taskId) && pull.mergedAt <= release.publishedAt,
      );
      if (!open.length) continue;
      const previous = releases[index - 1];
      const range = previous ? await github.range(previous.tagName, release.tagName) : null;
      const named = new Set(
        range?.subjects.flatMap((subject) => taskNumbers(projectKey, subject)) ?? [],
      );
      const checked = new Map<string, boolean | null>();
      let unanswered = 0;
      for (const pull of open) {
        if (planned.has(pull.taskId)) continue;
        const sha = pull.sha && /^[a-f0-9]{40}$/i.test(pull.sha) ? pull.sha.toLowerCase() : null;
        let included: boolean | null = null;
        if ((sha && range?.shas.has(sha)) || named.has(pull.number)) included = true;
        else if (sha && range?.complete) included = false;
        else if (sha) {
          if (!checked.has(sha) && checks < MAX_COMMIT_CHECKS && unanswered < MAX_UNANSWERED) {
            checks++;
            const answer = await github.contains(release.tagName, sha);
            if (answer === null) unanswered++;
            checked.set(sha, answer);
          }
          included = checked.get(sha) ?? null;
        }
        const inWindow = !previous || pull.mergedAt > previous.publishedAt;
        if (included ?? inWindow)
          planned.set(pull.taskId, {
            taskId: pull.taskId,
            releaseId: release.id,
            matchedBy: included ? 'ancestry' : 'window',
          });
      }
    }
  } catch (error) {
    if (!(error instanceof GithubApiError)) throw error;
    return { plan: [...planned.values()], limited: error };
  }
  return { plan: [...planned.values()], limited: null };
}

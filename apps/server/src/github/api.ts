import { z } from 'zod';
import { containsMerge } from './compare';

const REQUEST_TIMEOUT_MS = 10_000;
const PAGE_SIZE = 100;

/** Why GitHub's history could not be read, in words for the person who asked for it. */
export class GithubApiError extends Error {
  constructor(
    message: string,
    readonly status: 422 | 429 | 502,
    /** Seconds until GitHub takes requests again, when it says. */
    readonly retryAfter?: number,
    /** GitHub's own status, when it answered with one. */
    readonly answered?: number,
  ) {
    super(message);
  }
}

const comparison = z.object({
  total_commits: z.int().nonnegative(),
  commits: z.array(z.object({ sha: z.string(), commit: z.object({ message: z.string() }) })),
});

/** The commits one release has and the one before it does not. */
export type ReleaseRange = {
  shas: Set<string>;
  subjects: string[];
  /** GitHub lists at most 250, so a commit missing from a longer range proves nothing. */
  complete: boolean;
};

async function limitedFor(response: Response): Promise<{ retryAfter?: number } | null> {
  if (response.status !== 403 && response.status !== 429) return null;
  const wait = Number(response.headers.get('retry-after') ?? Number.NaN);
  if (Number.isFinite(wait)) return { retryAfter: Math.max(1, Math.ceil(wait)) };
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(response.headers.get('x-ratelimit-reset') ?? Number.NaN) * 1000;
    return Number.isFinite(reset)
      ? { retryAfter: Math.max(1, Math.ceil((reset - Date.now()) / 1000)) }
      : {};
  }
  if (response.status === 429) return {};
  // A secondary limit may say so only in its body. Otherwise a 403 is a missing permission.
  const body = await response
    .clone()
    .text()
    .catch(() => '');
  return /rate limit/i.test(body) ? {} : null;
}

/**
 * Reads one repository with a connection's token. Once GitHub limits it or the deadline
 * passes it makes no more requests.
 */
export class GithubApi {
  private limited: GithubApiError | null = null;

  constructor(
    private readonly repo: string,
    private readonly token: string,
    private readonly deadline: AbortSignal,
  ) {}

  private request = async (url: string, init: RequestInit = {}) => {
    if (this.limited) throw this.limited;
    this.deadline.throwIfAborted();
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.any([this.deadline, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    const limit = await limitedFor(response);
    if (limit) {
      this.limited = new GithubApiError(
        'GitHub’s rate limit for this token is used up. Try again later.',
        429,
        limit.retryAfter,
      );
      throw this.limited;
    }
    return response;
  };

  /** A path of the repository, or GitHub's search when it starts with `/`. */
  private async read(path: string) {
    let response: Response;
    let body: unknown;
    const url = path.startsWith('/')
      ? `https://api.github.com${path}`
      : `https://api.github.com/repos/${this.repo}/${path}`;
    try {
      response = await this.request(url, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.token}`,
          'User-Agent': 'Throw',
        },
        // The token goes to GitHub alone, so a moved repository is reported, not followed.
        redirect: 'manual',
      });
      if (response.ok) body = await response.json();
    } catch (error) {
      if (error instanceof GithubApiError) throw error;
      throw new GithubApiError('GitHub could not be reached. Try again later.', 502);
    }
    if (response.ok) return { body, headers: response.headers };
    if (response.status === 401)
      throw new GithubApiError(
        'GitHub refused the access token. Paste a new one.',
        422,
        undefined,
        401,
      );
    if (response.status === 403 || response.status === 404)
      throw new GithubApiError(
        'The access token cannot read this repository. It needs read access to its contents and pull requests.',
        422,
        undefined,
        response.status,
      );
    if (response.status >= 300 && response.status < 400)
      throw new GithubApiError(
        'The repository has moved on GitHub. Update the connection to its new name.',
        422,
      );
    throw new GithubApiError(
      `GitHub answered with an error (${response.status}).`,
      502,
      undefined,
      response.status,
    );
  }

  /**
   * An issue, or a pull request as the issues API tells it, by number. The token needs Issues:
   * Read for the first. Thrown as GitHub answered.
   */
  async issue(number: number): Promise<unknown> {
    return (await this.read(`issues/${number}`)).body;
  }

  /** A single pull request by number, thrown as GitHub answered. */
  async pullRequest(number: number): Promise<unknown> {
    return (await this.read(`pulls/${number}`)).body;
  }

  /**
   * The repository's most recently updated issues and pull requests, on one page. The token
   * needs Issues: Read.
   */
  async recentItems(count: number): Promise<unknown> {
    return (await this.read(`issues?state=all&sort=updated&direction=desc&per_page=${count}`)).body;
  }

  /** Its most recently updated pull requests, on one page. Pull requests: Read is enough. */
  async recentPulls(count: number): Promise<unknown> {
    return (await this.read(`pulls?state=all&sort=updated&direction=desc&per_page=${count}`)).body;
  }

  /**
   * GitHub's search over this repository's issues and pull requests. Search reads only what the
   * token may, so a token without Issues: Read finds pull requests alone.
   */
  async search(text: string, count: number): Promise<unknown> {
    const scope = ` repo:${this.repo}`;
    // GitHub refuses a search longer than 256 characters, qualifiers included.
    const q = encodeURIComponent(
      `${text.slice(0, Math.max(0, 256 - scope.length)).trim()}${scope}`,
    );
    return (await this.read(`/search/issues?q=${q}&per_page=${count}`)).body;
  }

  /** A single pull request for a manual link. Failure leaves the usual link defaults in place. */
  async pull(number: number): Promise<unknown> {
    try {
      return (await this.read(`pulls/${number}`)).body;
    } catch {
      return null;
    }
  }

  /**
   * Up to `pages` pages of a list. A failure after the first page keeps what was read and
   * says the list is cut short; one on the first page is thrown.
   */
  async list(path: string, pages: number): Promise<{ items: unknown[]; truncated: boolean }> {
    const items: unknown[] = [];
    for (let page = 1; page <= pages; page++) {
      try {
        const query = `per_page=${PAGE_SIZE}&page=${page}`;
        const { body, headers } = await this.read(
          `${path}${path.includes('?') ? '&' : '?'}${query}`,
        );
        const rows = z.array(z.unknown()).safeParse(body).data;
        if (!rows) throw new GithubApiError('GitHub’s answer could not be read.', 502);
        items.push(...rows);
        if (!/\brel="next"/.test(headers.get('link') ?? '')) return { items, truncated: false };
      } catch (error) {
        if (page === 1) throw error;
        return { items, truncated: true };
      }
    }
    return { items, truncated: true };
  }

  /**
   * The commits of `head` that `base` lacks, or null when GitHub cannot compare them. Thrown
   * when the rate limit kept it from answering, as it will answer later.
   */
  async range(base: string, head: string): Promise<ReleaseRange | null> {
    try {
      const { body } = await this.read(
        `compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      );
      const data = comparison.safeParse(body).data;
      if (!data) return null;
      return {
        shas: new Set(data.commits.map(({ sha }) => sha.toLowerCase())),
        subjects: data.commits.map(({ commit }) => commit.message.split('\n', 1)[0]!),
        complete: data.commits.length >= data.total_commits,
      };
    } catch {
      if (this.limited) throw this.limited;
      return null;
    }
  }

  /** Whether a tag contains a commit, or null when GitHub cannot say. Thrown as `range` is. */
  async contains(tag: string, sha: string) {
    const answer = await containsMerge(
      this.repo,
      tag,
      sha,
      this.token,
      this.deadline,
      this.request,
    );
    if (answer === null && this.limited) throw this.limited;
    return answer;
  }
}

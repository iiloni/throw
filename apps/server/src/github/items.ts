import { createHash } from 'node:crypto';
import {
  type GithubItem,
  type GithubItemsGap,
  type GithubItemsResponse,
  githubItemUrl,
  sameGithubRepository,
} from '@throw/shared';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/client';
import { githubConnections, projectGithubConnections, projects } from '../db/schema';
import { memberWorkspaces } from '../lib/workspaces';
import { decryptSecret } from '../webhooks/signing';
import { GithubApi, GithubApiError } from './api';
import { githubSecretKey } from './config';
import { LinkError } from './manualLinks';

/**
 * Pull requests and issues to offer in the Link to GitHub picker (THR-175), read from GitHub
 * with each followed repository's token. Throw keeps only linked items, so the rest must be
 * asked for. Answers are kept a minute per repository and question, since GitHub allows a
 * token about thirty searches a minute and a picker asks as a person types.
 */

const RECENT_COUNT = 30;
const SEARCH_COUNT = 20;
const SHOWN_MAX = 60;
const DEADLINE_MS = 8000;
export const ITEMS_FRESH_MS = 60_000;
/** How long a token found unable to read issues is taken at its word. */
const ISSUES_DENIED_MS = 10 * 60_000;
/** How long to leave a limited token alone when GitHub does not say. */
const LIMITED_MS = 60_000;
const MAX_KEPT = 500;

const number = z.int().positive().max(2147483647);
const updatedAt = z.iso.datetime({ offset: true });

/** An issue or pull request as the issues and search APIs tell it. */
const issueLike = z.object({
  number,
  title: z.string(),
  state: z.enum(['open', 'closed']),
  updated_at: updatedAt,
  draft: z.boolean().nullish(),
  pull_request: z.object({ merged_at: updatedAt.nullish() }).nullish(),
  repository_url: z.string().optional(),
});
/** A pull request as the pulls API tells it. */
const pullLike = z.object({
  number,
  title: z.string(),
  state: z.enum(['open', 'closed']),
  updated_at: updatedAt,
  draft: z.boolean().nullish(),
  merged_at: updatedAt.nullish(),
});
const searchResult = z.object({ items: z.array(z.unknown()) });

type Reason = GithubItemsGap['reason'];
type Answer = { items: GithubItem[]; gap: Reason | null };
export type ItemsQuestion =
  | { mode: 'recent' }
  | { mode: 'search'; text: string }
  | { mode: 'number'; number: number };

function fromIssue(repo: string, raw: unknown): GithubItem | null {
  const data = issueLike.safeParse(raw).data;
  // Search reads every repository the token can, whatever the text asked for.
  if (!data?.repository_url || !sameRepositoryUrl(data.repository_url, repo)) return null;
  const pull = data.pull_request;
  const kind = pull ? 'pr' : 'issue';
  return {
    repo,
    kind,
    number: data.number,
    url: githubItemUrl(repo, kind, data.number),
    title: data.title,
    state: pull?.merged_at
      ? 'merged'
      : data.state === 'closed'
        ? 'closed'
        : pull && data.draft
          ? 'draft'
          : 'open',
    updatedAt: new Date(data.updated_at).toISOString(),
  };
}
function fromPull(repo: string, raw: unknown): GithubItem | null {
  const data = pullLike.safeParse(raw).data;
  if (!data) return null;
  return {
    repo,
    kind: 'pr',
    number: data.number,
    url: githubItemUrl(repo, 'pr', data.number),
    title: data.title,
    state: data.merged_at
      ? 'merged'
      : data.state === 'closed'
        ? 'closed'
        : data.draft
          ? 'draft'
          : 'open',
    updatedAt: new Date(data.updated_at).toISOString(),
  };
}
const sameRepositoryUrl = (url: string, repo: string) =>
  url.toLowerCase() === `https://api.github.com/repos/${repo.toLowerCase()}`;
const listOf = (body: unknown) => z.array(z.unknown()).safeParse(body).data ?? [];

/** Without the qualifiers that would reach past the repository Throw names. */
export function searchText(text: string) {
  return text
    .replace(/(?:^|\s)-?(?:repo|org|user|owner):\S*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const kept = new Map<string, { at: number; answer: Promise<Answer> }>();
const limitedUntil = new Map<string, number>();
const issuesDeniedAt = new Map<string, number>();

/** For tests: forget every answer and limit. */
export function forgetGithubItems() {
  kept.clear();
  limitedUntil.clear();
  issuesDeniedAt.clear();
}

function prune(now: number) {
  for (const [key, entry] of kept)
    if (now - entry.at >= ITEMS_FRESH_MS || kept.size > MAX_KEPT) kept.delete(key);
    else break;
  for (const [key, until] of limitedUntil) if (until <= now) limitedUntil.delete(key);
  for (const [key, at] of issuesDeniedAt)
    if (now - at >= ISSUES_DENIED_MS) issuesDeniedAt.delete(key);
}

const denied = (error: unknown) =>
  error instanceof GithubApiError && (error.answered === 403 || error.answered === 404);

/** Asks GitHub once; what it cannot answer becomes a gap rather than an error. */
async function ask(
  repo: string,
  token: string,
  tokenKey: string,
  question: ItemsQuestion,
): Promise<Answer> {
  const api = new GithubApi(repo, token, AbortSignal.timeout(DEADLINE_MS));
  const issuesKey = `${tokenKey}:${repo.toLowerCase()}`;
  const denyIssues = () => issuesDeniedAt.set(issuesKey, Date.now());
  if (question.mode === 'search') {
    const body = searchResult.safeParse(await api.search(question.text, SEARCH_COUNT)).data;
    if (!body) throw new GithubApiError('GitHub’s answer could not be read.', 502);
    return {
      items: body.items.map((raw) => fromIssue(repo, raw)).filter((item) => item !== null),
      // Search hides what the token cannot read, so only an earlier refusal says so.
      gap: issuesDeniedAt.has(issuesKey) ? 'issues' : null,
    };
  }
  if (question.mode === 'recent') {
    try {
      const rows = listOf(await api.recentItems(RECENT_COUNT));
      issuesDeniedAt.delete(issuesKey);
      return {
        items: rows.map((raw) => fromIssue(repo, raw)).filter((item) => item !== null),
        gap: null,
      };
    } catch (error) {
      if (!denied(error)) throw error;
      denyIssues();
      const rows = listOf(await api.recentPulls(RECENT_COUNT));
      return {
        items: rows.map((raw) => fromPull(repo, raw)).filter((item) => item !== null),
        gap: 'issues',
      };
    }
  }
  try {
    const item = fromIssue(repo, await api.issue(question.number));
    return { items: item && item.number === question.number ? [item] : [], gap: null };
  } catch (error) {
    if (!denied(error)) throw error;
    // A 404 is a missing issue, unless the token has already been found unable to read issues.
    const refused =
      (error instanceof GithubApiError && error.answered === 403) || issuesDeniedAt.has(issuesKey);
    if (refused) denyIssues();
    try {
      const item = fromPull(repo, await api.pullRequest(question.number));
      return { items: item && item.number === question.number ? [item] : [], gap: null };
    } catch (pullError) {
      if (!denied(pullError)) throw pullError;
      return { items: [], gap: refused ? 'issues' : null };
    }
  }
}

function answerFor(
  connectionId: string,
  repo: string,
  token: string,
  question: ItemsQuestion,
): Promise<Answer> {
  const now = Date.now();
  prune(now);
  const tokenKey = createHash('sha256').update(token).digest('base64url');
  const bucket = `${tokenKey}:${question.mode === 'search' ? 'search' : 'core'}`;
  const key = [
    connectionId,
    tokenKey,
    question.mode,
    question.mode === 'search'
      ? question.text.toLowerCase()
      : question.mode === 'number'
        ? question.number
        : '',
  ].join('\u0000');
  const known = kept.get(key);
  if (known && now - known.at < ITEMS_FRESH_MS) return known.answer;
  if ((limitedUntil.get(bucket) ?? 0) > now) return Promise.resolve({ items: [], gap: 'limited' });
  const answer = ask(repo, token, tokenKey, question).then(
    (found) => {
      // A number not there yet may be opened any moment, so only what was found is kept.
      if (
        question.mode === 'number' &&
        found.items.length === 0 &&
        kept.get(key)?.answer === answer
      )
        kept.delete(key);
      return found;
    },
    (error: unknown): Answer => {
      kept.delete(key);
      if (error instanceof GithubApiError && error.status === 429) {
        limitedUntil.set(
          bucket,
          Date.now() + (error.retryAfter !== undefined ? error.retryAfter * 1000 : LIMITED_MS),
        );
        return { items: [], gap: 'limited' };
      }
      return { items: [], gap: 'unavailable' };
    },
  );
  kept.delete(key);
  kept.set(key, { at: now, answer });
  return answer;
}

const stateRank: Record<GithubItem['state'], number> = { open: 0, draft: 0, merged: 1, closed: 1 };

/** Open and draft items first, then the most recently updated. */
export const compareGithubItems = (a: GithubItem, b: GithubItem) =>
  stateRank[a.state] - stateRank[b.state] ||
  b.updatedAt.localeCompare(a.updatedAt) ||
  a.repo.localeCompare(b.repo) ||
  b.number - a.number;

/**
 * What the picker offers from the repositories a project follows and has on, for a member of
 * its workspace. A repository without a token, or that GitHub would not answer for, is a gap.
 */
export async function findGithubItems(
  userId: string,
  projectId: string,
  question: ItemsQuestion,
  repo?: string,
): Promise<GithubItemsResponse> {
  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.id, projectId),
        isNull(projects.deletedAt),
        inArray(projects.workspaceId, memberWorkspaces(db, userId)),
      ),
    );
  if (!project) throw new LinkError('Project not found', 404);
  // Text that was only qualifiers reaching past the project's repositories asks for nothing.
  if (question.mode === 'search' && !question.text) return { items: [], gaps: [] };
  const connections = await db
    .select({
      id: githubConnections.id,
      repo: githubConnections.repository,
      authMode: githubConnections.authMode,
      encryptedToken: githubConnections.encryptedToken,
    })
    .from(projectGithubConnections)
    .innerJoin(githubConnections, eq(githubConnections.id, projectGithubConnections.connectionId))
    .innerJoin(projects, eq(projects.id, projectGithubConnections.projectId))
    .where(
      and(
        eq(projectGithubConnections.projectId, projectId),
        eq(githubConnections.workspaceId, projects.workspaceId),
        eq(githubConnections.enabled, true),
        inArray(projects.workspaceId, memberWorkspaces(db, userId)),
      ),
    )
    .orderBy(githubConnections.repository);
  const asked = connections.filter(
    (connection) => repo === undefined || sameGithubRepository(connection.repo, repo),
  );
  const answers = await Promise.all(
    asked.map(async (connection): Promise<Answer & { repo: string }> => {
      const token =
        connection.authMode === 'token' && connection.encryptedToken
          ? decryptSecret(connection.encryptedToken, githubSecretKey)
          : null;
      if (!token) return { repo: connection.repo, items: [], gap: 'token' };
      return {
        repo: connection.repo,
        ...(await answerFor(connection.id, connection.repo, token, question)),
      };
    }),
  );
  return {
    items: answers
      .flatMap((answer) => answer.items)
      .sort(compareGithubItems)
      .slice(0, SHOWN_MAX),
    gaps: answers.flatMap(({ repo, gap }) => (gap ? [{ repo, reason: gap }] : [])),
  };
}

/** The question a request asks: a number, a search, or the recent items. */
export function itemsQuestion(input: { q?: string; number?: number }): ItemsQuestion {
  if (input.number !== undefined) return { mode: 'number', number: input.number };
  const asked = input.q?.trim() ?? '';
  return asked ? { mode: 'search', text: searchText(asked) } : { mode: 'recent' };
}

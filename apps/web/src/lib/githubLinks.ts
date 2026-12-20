import {
  GITHUB_ITEM_QUERY_MAX,
  type GithubItem,
  type GithubItemsGap,
  type GithubItemsQuery,
  type GithubItemsResponse,
  githubItemUrl,
  parseGithubLink,
  sameGithubRepository,
  type TaskGithubLink,
} from '@throw/shared';
import { useEffect, useMemo } from 'react';
import { ApiError, api } from './api';
import { awaitGithubLinksTxid } from './collections';
import { CompatibilityError } from './compatibility';
import { createStore } from './store';
import { useSyncStatus } from './syncStatus';

/**
 * A task's pull request and issue links (ADR 0017, THR-124): how cards and the task pane word
 * and colour them, and the online-only actions that add and remove them.
 */

type Kind = TaskGithubLink['kind'];
type State = TaskGithubLink['state'];
type Checks = NonNullable<TaskGithubLink['checksSummary']>;
type Review = NonNullable<TaskGithubLink['reviewDecision']>;

export const githubStateLabel: Record<State, string> = {
  draft: 'Draft',
  open: 'Open',
  merged: 'Merged',
  closed: 'Closed',
};

export const githubReviewLabel: Record<Review, string> = {
  approved: 'Approved',
  changes_requested: 'Changes requested',
  pending: 'Review pending',
};

export const githubKindLabel: Record<Kind, string> = { pr: 'Pull request', issue: 'Issue' };

/** A project color (`data-color`) for each state, as GitHub tells them apart. */
export type GithubTone = 'green' | 'gray' | 'violet' | 'red';

/**
 * Open is green and a draft gray; a merged pull request and a closed issue (most often done)
 * are violet, and a pull request closed without merging is red. An open pull request whose
 * checks fail takes red too, since that is what needs attention.
 */
export function githubTone(
  link: Pick<TaskGithubLink, 'kind' | 'state' | 'checksSummary'>,
): GithubTone {
  if (link.state === 'merged') return 'violet';
  if (link.state === 'closed') return link.kind === 'issue' ? 'violet' : 'red';
  if (link.kind === 'pr' && link.checksSummary?.state === 'failing') return 'red';
  return link.state === 'draft' ? 'gray' : 'green';
}

/** Whether the item is still being worked on. */
export const githubActive = (link: Pick<TaskGithubLink, 'state'>) =>
  link.state === 'open' || link.state === 'draft';

/** The checks in words, failures first, leaving out counts of none: `1 failed, 4 passed`. */
export function githubChecksText(checks: Checks) {
  const parts = [
    checks.failed && `${checks.failed} failed`,
    checks.pending && `${checks.pending} pending`,
    checks.passed && `${checks.passed} passed`,
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'No checks';
}

/** `owner/repo#12`, as GitHub refers to an item. */
export const githubReference = (link: Pick<TaskGithubLink, 'repo' | 'number'>) =>
  `${link.repo}#${link.number}`;

/** What a screen reader hears for a link: kind, reference, title, state, review and checks. */
export function githubLinkLabel(link: TaskGithubLink) {
  return [
    `${githubKindLabel[link.kind]} ${githubReference(link)}: ${link.title}`,
    githubStateLabel[link.state],
    link.kind === 'pr' && link.reviewDecision && githubReviewLabel[link.reviewDecision],
    link.kind === 'pr' && link.checksSummary && `checks ${githubChecksText(link.checksSummary)}`,
  ]
    .filter(Boolean)
    .join(', ');
}

const stateRank: Record<State, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/**
 * A task's links in the order the pane lists them and a card picks its mark from: pull
 * requests before issues, work in progress before finished work, then the newest.
 */
export function compareGithubLinks(a: TaskGithubLink, b: TaskGithubLink) {
  return (
    (a.kind === b.kind ? 0 : a.kind === 'pr' ? -1 : 1) ||
    stateRank[a.state] - stateRank[b.state] ||
    b.updatedAt.localeCompare(a.updatedAt) ||
    b.number - a.number ||
    a.id.localeCompare(b.id)
  );
}

export const sortGithubLinks = (links: readonly TaskGithubLink[]) =>
  [...links].sort(compareGithubLinks);

/** Each task's pull requests, sorted, for board cards. Issues stay in the task pane. */
export function pullRequestsByTask(
  links: readonly TaskGithubLink[],
): ReadonlyMap<string, readonly TaskGithubLink[]> {
  const byTask = new Map<string, TaskGithubLink[]>();
  for (const link of links) {
    if (link.kind !== 'pr') continue;
    const list = byTask.get(link.taskId);
    if (list) list.push(link);
    else byTask.set(link.taskId, [link]);
  }
  for (const list of byTask.values()) list.sort(compareGithubLinks);
  return byTask;
}

type LinkedItem = Pick<TaskGithubLink, 'repo' | 'kind' | 'number'>;

export type PastedGithubItem = LinkedItem & {
  url: string;
  /** Its title, when another task's link already carries it. */
  title: string | null;
  /** Why it cannot be linked here. */
  problem: string | null;
};

// Any page of an item, such as a pull request's files or one of its comments.
const itemAddress =
  /^(https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:pull|issues)\/\d+)(?:[/?#]\S*)?$/i;
// `#12`, `repo#12` or `owner/repo#12`.
const shorthand = /^(?:(?:([\w.-]+)\/)?([\w.-]+))?#([1-9]\d*)$/;

/** The repository's name without its owner, as `repo#12` names it. */
export const githubRepositoryName = (repository: string) =>
  repository.slice(repository.indexOf('/') + 1);

/** `a/b`, `a/b and c/d` or `a/b, c/d or e/f`. */
export function listRepositories(repositories: readonly string[], word: 'and' | 'or') {
  if (repositories.length < 2) return repositories.join('');
  return `${repositories.slice(0, -1).join(', ')} ${word} ${repositories.at(-1)}`;
}

/** Why an item of another repository cannot be linked to the project's tasks. */
export const followedRepositoriesText = (repositories: readonly string[]) =>
  `This project follows ${listRepositories(repositories, 'and')}.`;

/** Whether the text is `#12`, `repo#12` or `owner/repo#12`. */
export const githubShorthand = (text: string) => shorthand.test(text.trim());

/** Whether the text is `repo#12` or `owner/repo#12`, naming a repository. */
export const namesGithubRepository = (text: string) => !!shorthand.exec(text.trim())?.[2];

/**
 * What typed or pasted text would add to a task: a pull request's or issue's address, or a
 * number of a repository the project follows: `#12` in any of them, `repo#12` in those of that
 * name, `owner/repo#12` in that one. Each says why it cannot be added here, if it cannot. Empty
 * when the text names no such item, so a search goes on as one. GitHub numbers pull requests
 * and issues together, so a number offers, in each repository, the kind another link in the
 * project knows it as, or both when none does; repositories where it is known come first.
 */
export function pastedGithubItems(
  text: string,
  repositories: readonly string[],
  links: readonly LinkedItem[],
  known: readonly (LinkedItem & Pick<TaskGithubLink, 'title'>)[] = [],
): PastedGithubItem[] {
  const value = text.trim();
  const describe = (item: NonNullable<ReturnType<typeof parseGithubLink>>) => {
    const same = (link: LinkedItem) =>
      sameGithubRepository(link.repo, item.repo) &&
      link.kind === item.kind &&
      link.number === item.number;
    const found = known.find((link) => same(link) && link.title !== githubReference(link));
    const followed = repositories.find((repository) => sameGithubRepository(repository, item.repo));
    return {
      ...item,
      repo: followed ?? item.repo,
      title: found?.title ?? null,
      problem: !followed
        ? followedRepositoriesText(repositories)
        : links.some(same)
          ? 'Already linked to this task.'
          : null,
      known: known.some(same),
    };
  };
  const strip = ({ known: _, ...item }: ReturnType<typeof describe>): PastedGithubItem => item;

  const short = shorthand.exec(value);
  if (short) {
    const [, owner, name, number] = short;
    const chosen = repositories.filter((repository) =>
      owner
        ? sameGithubRepository(repository, `${owner}/${name}`)
        : name
          ? githubRepositoryName(repository).toLowerCase() === name.toLowerCase()
          : true,
    );
    const groups = chosen.map((repository) => {
      const items = (['pr', 'issue'] as const)
        .map((kind) => parseGithubLink(githubItemUrl(repository, kind, Number(number))))
        .filter((item) => item !== null)
        .map(describe);
      const certain = items.filter((item) => item.known);
      return certain.length ? certain : items;
    });
    const isKnown = (group: ReturnType<typeof describe>[]) => group.some((item) => item.known);
    return [...groups.filter(isKnown), ...groups.filter((group) => !isKnown(group))]
      .flat()
      .map(strip);
  }
  const address = itemAddress.exec(value)?.[1];
  const item = address ? parseGithubLink(address) : null;
  return item ? [strip(describe(item))] : [];
}

/** The repositories each project the device has asked about can link from, while it links. */
const repositories = createStore<
  ReadonlyMap<string, { repositories: readonly string[]; at: number }>
>(new Map());
const FRESH_MS = 60_000;

function remember(projectId: string, followed: readonly string[], at = Date.now()) {
  repositories.set(new Map(repositories.get()).set(projectId, { repositories: followed, at }));
}

const asking = new Map<string, Promise<void>>();

/** Asks the server once at a time per project, however many pickers want to know. */
function ask(projectId: string) {
  if (asking.has(projectId)) return;
  const request = api
    .githubConnection(projectId, AbortSignal.timeout(10_000))
    .then(({ connection, connections }) =>
      remember(
        projectId,
        // Servers older than workspace connections (THR-233) name only one.
        (connections ?? (connection ? [connection] : []))
          .filter((followed) => followed.enabled)
          .map((followed) => followed.repository),
      ),
    )
    .catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 404) remember(projectId, []);
    })
    .finally(() => asking.delete(projectId));
  asking.set(projectId, request);
}

/**
 * The repositories a project can link pull requests and issues from: those it follows whose
 * connection is on. Empty when there are none, or the server is older than the integration.
 * Undefined until the device has been able to ask. Asked again after a minute, or once back
 * online; a failed request keeps what was known.
 */
export function useGithubRepositories(projectId: string): readonly string[] | undefined {
  const known = repositories.use().get(projectId);
  const fresh = known !== undefined && Date.now() - known.at < FRESH_MS;
  const { offline } = useSyncStatus();
  useEffect(() => {
    if (!fresh && !offline) ask(projectId);
  }, [projectId, fresh, offline]);
  return known?.repositories;
}

/**
 * Forgets that the project follows the item's repository, which the server just refused, and
 * asks again what it follows.
 */
function forgetRepository(projectId: string, url: string) {
  const known = repositories.get().get(projectId);
  if (!known) return;
  const repo = parseGithubLink(url)?.repo;
  remember(
    projectId,
    known.repositories.filter(
      (repository) => repo === undefined || !sameGithubRepository(repository, repo),
    ),
    0,
  );
}

export class GithubLinkError extends Error {}

function linkErrorMessage(error: unknown, adding: boolean) {
  if (error instanceof CompatibilityError) return 'Update Throw to change GitHub links.';
  if (error instanceof ApiError) {
    if (error.status === 409)
      return 'Only items from a repository this project follows can be linked.';
    if (error.status === 400) return 'Paste the address of a pull request or an issue.';
    if (error.status === 404)
      return adding ? 'This task can no longer be linked.' : 'This server has no GitHub links.';
    return adding ? 'The link could not be added. Try again.' : 'The link could not be removed.';
  }
  return 'Could not reach the server. Try again once you are connected.';
}

/**
 * Links a pasted pull request or issue to the task and waits for the link to sync. A refusal
 * because the connection went away forgets that repository, so the picker stops offering it.
 */
export async function linkGithub(taskId: string, projectId: string, url: string) {
  try {
    const { txid } = await api.linkGithub(taskId, { url });
    if (txid !== null) await awaitGithubLinksTxid(txid);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) forgetRepository(projectId, url);
    throw new GithubLinkError(linkErrorMessage(error, true));
  }
}

/**
 * Links being removed. They leave the pane and the cards at once, as a write through the
 * outbox would, and come back only if the server refuses. They stay hidden a while after the
 * stream drops them, since a list emptied by sync holds its last rows (`steadyRows`).
 */
const removed = createStore<ReadonlySet<string>>(new Set());
const HIDDEN_AFTER_MS = 10_000;

function setRemoved(linkId: string, hidden: boolean) {
  const next = new Set(removed.get());
  if (hidden) next.add(linkId);
  else next.delete(linkId);
  removed.set(next);
}

/** The links without those being removed. */
export function useShownGithubLinks(links: readonly TaskGithubLink[]) {
  const hidden = removed.use();
  return useMemo(
    () => (hidden.size ? links.filter((link) => !hidden.has(link.id)) : links),
    [links, hidden],
  );
}

/** Removes a link, which works after the project disconnects too. */
export async function unlinkGithub(taskId: string, linkId: string) {
  setRemoved(linkId, true);
  try {
    const { txid } = await api.unlinkGithub(taskId, linkId);
    if (txid !== null) await awaitGithubLinksTxid(txid);
    setTimeout(() => setRemoved(linkId, false), HIDDEN_AFTER_MS);
  } catch (error) {
    setRemoved(linkId, false);
    throw new GithubLinkError(linkErrorMessage(error, false));
  }
}

/**
 * What the Link to GitHub picker asks the server for (THR-175): a project's recently updated
 * pull requests and issues, a search, or one number.
 */
export type GithubItemsQuestion =
  | { mode: 'recent' }
  | { mode: 'search'; text: string }
  | { mode: 'number'; number: number; repo?: string };

/** Any GitHub address or `…#12`, which names an item rather than searching for one. */
const githubText = /^(?:(?:https?:\/\/)?(?:www\.)?github\.com\/|(?:[\w.-]+(?:\/[\w.-]+)?)?#\d+$)/i;

/**
 * The question typed text asks: the number it names (in the repository an address or
 * `owner/repo#12` names), a search for other text, or null for none, such as another GitHub
 * page or empty text.
 */
export function githubItemQuestion(text: string): GithubItemsQuestion | null {
  const value = text.trim();
  if (!value) return null;
  const short = shorthand.exec(value);
  if (short) {
    const [, owner, name, number] = short;
    return {
      mode: 'number',
      number: Number(number),
      ...(owner ? { repo: `${owner}/${name}` } : {}),
    };
  }
  const address = itemAddress.exec(value)?.[1];
  const item = address ? parseGithubLink(address) : null;
  if (item) return { mode: 'number', number: item.number, repo: item.repo };
  if (githubText.test(value)) return null;
  return { mode: 'search', text: value.slice(0, GITHUB_ITEM_QUERY_MAX) };
}

/** Whether an item's title or number matches every word of a search, as the picker filters. */
export function githubItemMatches(item: Pick<GithubItem, 'title' | 'number'>, text: string) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean);
  const title = item.title.toLowerCase();
  return (
    words.length > 0 &&
    words.every((word) => title.includes(word) || `#${item.number}`.startsWith(word))
  );
}

export type GithubItemsState = {
  /**
   * `idle` asks nothing (no question, or offline); `unsupported` is a server older than search
   * or a project it will not search; `failed` could not reach it.
   */
  status: 'idle' | 'loading' | 'ready' | 'unsupported' | 'failed';
  items: readonly GithubItem[];
  gaps: readonly GithubItemsGap[];
};

const ITEMS_FRESH_MS = 60_000;
const FAILED_MS = 15_000;
/** A number GitHub has nothing for may be opened any moment, so it is asked again soon. */
const MISSING_FRESH_MS = 5_000;
/** Answers kept past freshness to show while they are asked again, and at most how many. */
const ITEMS_KEPT_MS = 10 * 60_000;
const ITEMS_KEPT_MAX = 100;
const UNSUPPORTED_MS = 10 * 60_000;
const SEARCH_DELAY_MS = 300;
const NONE: readonly never[] = [];

type KnownItems = { at: number; answer: GithubItemsResponse | 'failed' };
const itemAnswers = createStore<ReadonlyMap<string, KnownItems>>(new Map());
const unsupportedAt = createStore<ReadonlyMap<string, number>>(new Map());
const fetchingItems = new Set<string>();

function askItems(projectId: string, question: GithubItemsQuestion, key: string) {
  if (fetchingItems.has(key)) return;
  fetchingItems.add(key);
  const query: GithubItemsQuery =
    question.mode === 'number'
      ? { number: question.number, repo: question.repo }
      : question.mode === 'search'
        ? { q: question.text }
        : {};
  const settle = (answer: KnownItems['answer']) => {
    const now = Date.now();
    const next = new Map(
      [...itemAnswers.get()].filter(([known, { at }]) => known !== key && now - at < ITEMS_KEPT_MS),
    );
    for (const known of next.keys()) {
      if (next.size < ITEMS_KEPT_MAX) break;
      next.delete(known);
    }
    itemAnswers.set(next.set(key, { at: now, answer }));
  };
  void api
    .githubItems(projectId, query, AbortSignal.timeout(20_000))
    .then(settle, (error: unknown) => {
      if (
        (error instanceof ApiError && error.status === 404) ||
        error instanceof CompatibilityError
      )
        unsupportedAt.set(new Map(unsupportedAt.get()).set(projectId, Date.now()));
      else settle('failed');
    })
    .finally(() => fetchingItems.delete(key));
}

/**
 * GitHub's answer to a question about a project's items, kept a minute and shown while it is
 * asked again. A search waits until typing pauses. Nothing is asked offline, and a server
 * older than search (404) is left alone a while, so the picker falls back to pasting.
 */
export function useGithubItems(
  projectId: string,
  question: GithubItemsQuestion | null,
): GithubItemsState {
  const answers = itemAnswers.use();
  const unsupported = unsupportedAt.use().get(projectId);
  const { offline } = useSyncStatus();
  const key = question ? JSON.stringify([projectId, question]) : null;
  const known = key ? answers.get(key) : undefined;
  const now = Date.now();
  const refused = unsupported !== undefined && now - unsupported < UNSUPPORTED_MS;
  const missing =
    question?.mode === 'number' && known?.answer !== 'failed' && known?.answer.items.length === 0;
  const fresh =
    known !== undefined &&
    now - known.at <
      (known.answer === 'failed' ? FAILED_MS : missing ? MISSING_FRESH_MS : ITEMS_FRESH_MS);
  useEffect(() => {
    if (!key || fresh || offline || refused) return;
    const [project, asked] = JSON.parse(key) as [string, GithubItemsQuestion];
    const timer = setTimeout(
      () => askItems(project, asked, key),
      asked.mode === 'search' ? SEARCH_DELAY_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [key, fresh, offline, refused]);
  if (!question || offline) return { status: 'idle', items: NONE, gaps: NONE };
  if (refused) return { status: 'unsupported', items: NONE, gaps: NONE };
  // An older "not there" waits for GitHub's new answer rather than standing in for it.
  if (known && known.answer !== 'failed' && (fresh || !missing))
    return { status: 'ready', items: known.answer.items, gaps: known.answer.gaps };
  if (known && fresh) return { status: 'failed', items: NONE, gaps: NONE };
  return { status: 'loading', items: NONE, gaps: NONE };
}

/** For tests: forget what was learnt about projects' connections. */
export function resetGithubRepositories() {
  repositories.set(new Map());
  removed.set(new Set());
  itemAnswers.set(new Map());
  unsupportedAt.set(new Map());
  fetchingItems.clear();
}

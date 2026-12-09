import {
  type Comment,
  type LinkPreview,
  type Task,
  type TaskGithubLink,
  type TaskLink,
  taskLinks,
} from '@throw/shared';
import { useEffect, useMemo } from 'react';
import { toast } from 'sonner';
import { api } from './api';
import { useLinkPreviews, useTaskComments } from './collections';
import { CompatibilityError, useLinkPreviewsSupport } from './compatibility';
import { useDescriptionDraftDocument } from './descriptionDrafts';
import { getServerUrl } from './serverUrl';

/**
 * A link in a task's text with what the server found there (ADR 0020). `preview` is undefined
 * until the server has a row for it, as for a link written offline; its card then shows the
 * address alone.
 */
export type ResolvedLink = TaskLink & { preview: LinkPreview | undefined };

/**
 * The pull request or issue a GitHub address points at, as `owner/repo#number`, whatever page
 * of it (`/files`, a comment's anchor) the address opens. Pull requests and issues share one
 * numbering per repository, and GitHub redirects one path to the other, so the kind is left out.
 */
export function githubItemKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.hostname.toLowerCase().replace(/^www\./, '') !== 'github.com') return null;
  const match = /^\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/([1-9]\d*)(?:\/|$)/i.exec(
    parsed.pathname,
  );
  if (!match) return null;
  return `${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}#${Number(match[3])}`;
}

/**
 * Leaves out links to the pull requests and issues the task already has as GitHub links, so
 * one item never shows as two cards.
 */
export function withoutGithubLinks<T extends TaskLink>(
  links: readonly T[],
  github: readonly Pick<TaskGithubLink, 'repo' | 'number'>[],
): T[] {
  if (github.length === 0) return [...links];
  const linked = new Set(github.map((item) => `${item.repo.toLowerCase()}#${item.number}`));
  return links.filter((link) => {
    const key = githubItemKey(link.url);
    return key === null || !linked.has(key);
  });
}

/**
 * Comments in the order they were written, so their links follow the conversation. One still
 * on its way to the server has no time yet and comes last; ids are UUIDv7, in time order too.
 */
const byCreation = (a: Comment, b: Comment) =>
  (a.createdAt ?? '\uffff').localeCompare(b.createdAt ?? '\uffff') || a.id.localeCompare(b.id);

/**
 * A task's previewed links, its description's (or the draft's, while one is being written)
 * first and then its comments', without those its GitHub links already show, each with its
 * workspace's preview.
 */
export function resolveTaskLinks(
  description: Task['description'],
  comments: readonly Comment[],
  previews: ReadonlyMap<string, LinkPreview>,
  github: readonly Pick<TaskGithubLink, 'repo' | 'number'>[] = [],
  draft?: Task['description'],
): ResolvedLink[] {
  const bodies = [...comments].sort(byCreation).map((comment) => comment.body);
  return withoutGithubLinks(taskLinks(description, bodies, { draft }), github).map((link) => ({
    ...link,
    preview: previews.get(link.url),
  }));
}

/** The pause in typing after which a draft's new links are sent for previews. */
export const PREVIEW_REQUEST_DELAY_MS = 600;
// Asked for in this page's life, by `linkPreviewKey`; a failed request is forgotten.
const requested = new Set<string>();

/**
 * A description is saved only when its task closes, so the server has not seen the links being
 * written into it. Once typing pauses, this asks it to preview the ones without a preview, and
 * their cards fill in over sync while the task is open. A hint, like the typing heartbeat: the
 * save queues the same links, so a failed request (offline, an older server) stays silent.
 */
export function useRequestMissingPreviews(workspaceId: string, links: readonly ResolvedLink[]) {
  const supported = useLinkPreviewsSupport();
  const missing = links
    .filter((link) => !link.preview)
    .map((link) => link.url)
    .join('\n');
  useEffect(() => {
    if (!supported || !missing) return;
    const timer = setTimeout(() => {
      const keys = (url: string) => `${workspaceId} ${url}`;
      const urls = missing.split('\n').filter((url) => !requested.has(keys(url)));
      if (urls.length === 0) return;
      for (const url of urls) requested.add(keys(url));
      api.requestLinkPreviews({ workspaceId, urls }).catch(() => {
        for (const url of urls) requested.delete(keys(url));
      });
    }, PREVIEW_REQUEST_DELAY_MS);
    return () => clearTimeout(timer);
  }, [supported, workspaceId, missing]);
}

/** `resolveTaskLinks` for an open task, kept up to date as its text, draft and previews change. */
export function useTaskLinkPreviews(
  task: Pick<Task, 'id' | 'workspaceId' | 'description'>,
  github: readonly Pick<TaskGithubLink, 'repo' | 'number'>[],
) {
  const { comments, isLoading } = useTaskComments(task.id);
  const previews = useLinkPreviews(task.workspaceId);
  const draft = useDescriptionDraftDocument(task.id);
  const links = useMemo(
    () => resolveTaskLinks(task.description, comments, previews, github, draft),
    [task.description, comments, previews, github, draft],
  );
  useRequestMissingPreviews(task.workspaceId, links);
  return { links, isLoading };
}

/** A thumbnail or icon the server stored, loaded from it rather than from the site. */
export function assetUrl(hash: string) {
  return `${getServerUrl()}/api/link-previews/assets/${hash}`;
}

/** The title a link goes by: its page's title, or where it points while there is none. */
export function linkTitle(link: ResolvedLink) {
  if (link.preview?.title) return link.preview.title;
  try {
    const url = new URL(link.url);
    const path = url.pathname === '/' ? '' : decodeURI(url.pathname);
    return `${url.hostname.replace(/^www\./, '')}${path}`;
  } catch {
    return link.url;
  }
}

/** Asks the server to fetch a link again, as when a page has changed or failed to load. */
export async function refreshLinkPreview(workspaceId: string, url: string) {
  try {
    await api.refreshLinkPreview({ workspaceId, url });
  } catch (error) {
    toast(
      error instanceof CompatibilityError
        ? 'Update the server to refresh previews'
        : 'Could not refresh the preview',
    );
  }
}

export const canShare = () => typeof navigator !== 'undefined' && 'share' in navigator;

export function shareLink(link: ResolvedLink) {
  navigator.share({ url: link.href, title: link.preview?.title ?? undefined }).catch(() => {
    // Dismissing the share sheet rejects; there is nothing to report.
  });
}

export async function copyLink(href: string) {
  try {
    await navigator.clipboard.writeText(href);
    toast('Link copied');
  } catch {
    toast('Could not copy the link');
  }
}

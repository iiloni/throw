import { z } from 'zod';
import { timestampSchema } from './sync';

/**
 * Web links in a task's description and comments, and the previews the server keeps for them
 * (ADR 0020). Previews are derived from the text and never stored in it, so Markdown, MCP and
 * the editor keep the plain links.
 */

type Json = Record<string, unknown>;

/** A link in a task's text: `url` names its preview, `href` is what the text links to. */
export type TaskLink = { url: string; href: string };

/** Previews kept per task. Links past this still work in the text; they just get no card. */
export const MAX_TASK_LINKS = 20;

export const MAX_LINK_URL_LENGTH = 2048;

// Bare URLs in text. BlockNote turns typed and pasted URLs into links, but text written by MCP
// or imported elsewhere may hold plain ones.
const BARE_URL = /\bhttps?:\/\/[^\s<>"'`]+/gi;
// Punctuation that usually ends the sentence around a URL rather than the URL itself.
const TRAILING_PUNCTUATION = /[.,;:!?'")\]}>]+$/;
// `[text](url)` and `[text](<url> "title")` in Markdown.
const MARKDOWN_LINK =
  /\[[^\]\n]*\]\(\s*<?([^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+"[^"]*")?\s*\)/g;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null;
}

/**
 * The key a link's preview is stored under: an absolute http(s) URL without its fragment,
 * which only moves within the same page. Null for anything else: other schemes (`mailto:`,
 * `throw-mention:`), relative or malformed addresses, hosts with no dot (`localhost`) and
 * addresses that carry a user name or password.
 */
export function normalizeUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (!url.hostname.includes('.') && !url.hostname.startsWith('[')) return null;
  url.hash = '';
  const normalized = url.href;
  return normalized.length > MAX_LINK_URL_LENGTH ? null : normalized;
}

function trimBareUrl(match: string) {
  let url = match.replace(TRAILING_PUNCTUATION, '');
  // Keep a closing parenthesis that has its opening one inside the URL (Wikipedia titles).
  if (match.slice(url.length).startsWith(')') && url.includes('(')) url += ')';
  return url;
}

/** The web addresses written out in plain text, each with where it starts. */
export function findBareUrls(text: string): { index: number; url: string }[] {
  return [...text.matchAll(BARE_URL)].flatMap((match) => {
    const url = trimBareUrl(match[0]);
    return normalizeUrl(url) ? [{ index: match.index, url }] : [];
  });
}

function collect(hrefs: Iterable<string>): TaskLink[] {
  const links = new Map<string, TaskLink>();
  for (const href of hrefs) {
    const url = normalizeUrl(href);
    if (url && !links.has(url)) links.set(url, { url, href: href.trim() });
  }
  return [...links.values()];
}

/**
 * The web links in plain text or Markdown, in reading order, each once: Markdown link targets
 * and bare addresses.
 */
export function extractTextLinks(text: string): TaskLink[] {
  const found: { index: number; href: string }[] = [];
  // Blanked out once read, so the bare scan does not find the same target again.
  const rest = text.replace(MARKDOWN_LINK, (match: string, href: string, index: number) => {
    found.push({ index, href });
    return ' '.repeat(match.length);
  });
  for (const { index, url } of findBareUrls(rest)) found.push({ index, href: url });
  return collect(found.sort((a, b) => a.index - b.index).map((entry) => entry.href));
}

function visitInline(content: unknown, onHref: (href: string) => void) {
  if (typeof content === 'string') {
    for (const { url } of findBareUrls(content)) onHref(url);
    return;
  }
  if (Array.isArray(content)) {
    for (const item of content) visitInline(item, onHref);
    return;
  }
  if (!isObject(content)) return;
  if (content.type === 'link') {
    if (typeof content.href === 'string') onHref(content.href);
    return;
  }
  if (typeof content.text === 'string') {
    for (const { url } of findBareUrls(content.text)) onHref(url);
    return;
  }
  // Table blocks hold rows of cells, each cell being inline content.
  if (Array.isArray(content.rows)) {
    for (const row of content.rows) {
      if (!isObject(row) || !Array.isArray(row.cells)) continue;
      for (const cell of row.cells) {
        visitInline(Array.isArray(cell) || !isObject(cell) ? cell : cell.content, onHref);
      }
    }
    return;
  }
  visitInline(content.content, onHref);
}

function visitBlocks(blocks: readonly unknown[], onHref: (href: string) => void) {
  for (const block of blocks) {
    if (!isObject(block)) continue;
    visitInline(block.content, onHref);
    if (Array.isArray(block.children)) visitBlocks(block.children, onHref);
  }
}

/**
 * The web links in a BlockNote document (a description or a comment's body), in reading
 * order, each once: link marks and bare addresses in text. Mentions are `throw-mention:`
 * links and are left out.
 */
export function extractLinks(blocks: readonly unknown[] | null | undefined): TaskLink[] {
  if (!blocks) return [];
  const hrefs: string[] = [];
  visitBlocks(blocks, (href) => hrefs.push(href));
  return collect(hrefs);
}

/**
 * A task's previewed links: its description's, then its comments' in the order given, each
 * once and at most `MAX_TASK_LINKS`.
 */
export function taskLinks(
  description: readonly unknown[] | null | undefined,
  commentBodies: readonly (readonly unknown[] | null | undefined)[] = [],
): TaskLink[] {
  const links = new Map<string, TaskLink>();
  for (const document of [description, ...commentBodies]) {
    for (const link of extractLinks(document)) {
      if (links.size >= MAX_TASK_LINKS) return [...links.values()];
      if (!links.has(link.url)) links.set(link.url, link);
    }
  }
  return [...links.values()];
}

/** A URL's host as people say it: without `www.`. */
export function linkDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

export const LINK_PREVIEW_STATUSES = ['pending', 'ready', 'failed'] as const;
export type LinkPreviewStatus = (typeof LINK_PREVIEW_STATUSES)[number];

/** A 64-character hex SHA-256, naming a stored thumbnail or icon. */
export const linkAssetHashSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * What the server found at a link, as devices sync it. Previews belong to a workspace (ADR
 * 0004) and are keyed by normalized URL, so a link in several of its tasks is fetched once.
 * `hue` is the site's color as an OKLCH hue; the client supplies lightness and chroma per
 * theme. Null means the site has no clear color.
 */
export const linkPreviewSchema = z.object({
  workspaceId: z.uuid(),
  url: z.string(),
  status: z.enum(LINK_PREVIEW_STATUSES),
  title: z.string().nullable(),
  description: z.string().nullable(),
  siteName: z.string().nullable(),
  imageHash: linkAssetHashSchema.nullable(),
  imageWidth: z.number().int().nullable(),
  imageHeight: z.number().int().nullable(),
  iconHash: linkAssetHashSchema.nullable(),
  hue: z.number().int().min(0).max(359).nullable(),
  fetchedAt: timestampSchema.nullable(),
});
export type LinkPreview = z.infer<typeof linkPreviewSchema>;

/** Rows are one per workspace and URL. */
export const linkPreviewKey = (preview: Pick<LinkPreview, 'workspaceId' | 'url'>) =>
  `${preview.workspaceId} ${preview.url}`;

/** `POST /api/link-previews/refresh`: fetch a workspace's preview of a link again. */
export const refreshLinkPreviewSchema = z.object({
  workspaceId: z.uuid(),
  url: z.string().min(1).max(MAX_LINK_URL_LENGTH),
});
export type RefreshLinkPreview = z.infer<typeof refreshLinkPreviewSchema>;

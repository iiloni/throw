import { z } from 'zod';
import { colorSchema } from './colors';
import type { CommentBody } from './comments';

/**
 * `@mentions` in comments (docs/data-model.md, "Mentions"). A mention names who it is for by
 * id, a member's account or an agent (`agents`), so it keeps pointing at them however they
 * are renamed, and is drawn with their name as it is now.
 *
 * In a comment's body a mention is a link to `throw-mention:<kind>:<id>` whose text is `@` and
 * the name it was written with. Older apps show it as a link with that text, where a new kind
 * of inline content would stop them opening the comment, and the name stands in for anyone no
 * longer in the workspace. Agents writing Markdown through MCP type `@Name`, which the server
 * turns into a mention of the one participant with that name.
 */

export const mentionKindSchema = z.enum(['person', 'agent']);
export type MentionKind = z.infer<typeof mentionKindSchema>;

/** Someone a comment can mention: a member by user id, or an agent by its `agents` id. */
export const mentionableSchema = z.object({
  kind: mentionKindSchema,
  id: z.string().min(1),
  name: z.string().min(1),
  /** False for an agent with no connected token: mentions still name it, the picker hides it. */
  connected: z.boolean(),
  /** An agent's role line, shown beside its name in the picker. Absent on older servers. */
  subtitle: z.string().nullish(),
  /** An agent's color and bundled icon, for its pills and badges. Absent on older servers. */
  color: colorSchema.nullish(),
  icon: z.string().nullish(),
  /** A paused agent stays mentionable by id, and the picker hides it as a disconnected one. */
  paused: z.boolean().optional(),
});
export type Mentionable = z.infer<typeof mentionableSchema>;

/** `GET /api/workspaces/:id/mentionables`: who a comment in the workspace can mention. */
export const mentionablesResponseSchema = z.object({
  mentionables: z.array(mentionableSchema),
});
export type MentionablesResponse = z.infer<typeof mentionablesResponseSchema>;

/** A mention in a comment as agents and webhooks see it, with the name it has now. */
export const commentMentionSchema = mentionableSchema.pick({ kind: true, id: true, name: true });
export type CommentMention = z.infer<typeof commentMentionSchema>;

/** Who a mention is for. */
export type MentionTarget = { kind: MentionKind; id: string };

const SCHEME = 'throw-mention:';

export const mentionKey = ({ kind, id }: MentionTarget) => `${kind}:${id}`;

/** The link address a mention of `target` is stored as. */
export const mentionHref = (target: MentionTarget) =>
  `${SCHEME}${target.kind}:${encodeURIComponent(target.id)}`;

/** Who a link address mentions, or null for any other link. */
export function parseMentionHref(href: unknown): MentionTarget | null {
  if (typeof href !== 'string' || !href.startsWith(SCHEME)) return null;
  const [kind, id, ...rest] = href.slice(SCHEME.length).split(':');
  const parsed = mentionKindSchema.safeParse(kind === 'user' ? 'person' : kind);
  if (!parsed.success || !id || rest.length) return null;
  try {
    const decoded = decodeURIComponent(id);
    return decoded ? { kind: parsed.data, id: decoded } : null;
  } catch {
    return null;
  }
}

/** The text a mention is written with. */
export const mentionText = (name: string) => `@${name}`;

/** A mention of `target` as BlockNote inline content. */
export function mentionLink(target: MentionTarget & { name: string }) {
  return {
    type: 'link',
    href: mentionHref(target),
    content: [{ type: 'text', text: mentionText(target.name), styles: {} }],
  };
}

/** The name each participant has now, or undefined for anyone the reader does not know. */
export type MentionNames = (target: MentionTarget) => string | undefined;

/** Looks names up in a list of participants. */
export function mentionNames(mentionables: readonly Mentionable[]): MentionNames {
  const names = new Map(mentionables.map((m) => [mentionKey(m), m.name]));
  return (target) => names.get(mentionKey(target));
}

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .map((item) => (isNode(item) && typeof item.text === 'string' ? item.text : ''))
        .join('')
    : typeof content === 'string'
      ? content
      : '';

/** The name a mention link was written with, without its `@`. */
export const writtenName = (link: Node) => textOf(link.content).replace(/^@/, '').trim();

/** Calls `visit` with every inline item of a body: block content, table cells and children. */
function eachInline(body: CommentBody, visit: (item: Node, parent: unknown[]) => void) {
  function inline(content: unknown) {
    if (Array.isArray(content)) for (const item of content) if (isNode(item)) visit(item, content);
  }
  function block(value: unknown) {
    if (!isNode(value)) return;
    const { content } = value;
    if (Array.isArray(content)) inline(content);
    else if (isNode(content) && Array.isArray(content.rows))
      for (const row of content.rows)
        if (isNode(row) && Array.isArray(row.cells))
          for (const cell of row.cells) inline(isNode(cell) ? cell.content : cell);
    if (Array.isArray(value.children)) for (const child of value.children) block(child);
  }
  for (const value of body) block(value);
}

/**
 * Who a comment mentions, once each in the order first mentioned, named as `names` knows them
 * now, or as they were written for anyone it does not.
 */
export function commentMentions(body: CommentBody, names?: MentionNames): CommentMention[] {
  const seen = new Set<string>();
  const mentions: CommentMention[] = [];
  eachInline(body, (item) => {
    if (item.type !== 'link') return;
    const target = parseMentionHref(item.href);
    if (!target || seen.has(mentionKey(target))) return;
    seen.add(mentionKey(target));
    const name = names?.(target) ?? writtenName(item);
    if (name) mentions.push({ ...target, name });
  });
  return mentions;
}

/**
 * The body with each mention's text set to its participant's name now, for showing or editing.
 * The same body comes back when nothing changed.
 */
export function withMentionNames(body: CommentBody, names: MentionNames): CommentBody {
  let changed = false;
  function inline(content: unknown): unknown {
    if (!Array.isArray(content)) return content;
    let copy: unknown[] | null = null;
    content.forEach((item, index) => {
      if (!isNode(item) || item.type !== 'link') return;
      const target = parseMentionHref(item.href);
      const name = target && names(target);
      if (!name || textOf(item.content) === mentionText(name)) return;
      copy ??= [...content];
      copy[index] = { ...item, content: [{ type: 'text', text: mentionText(name), styles: {} }] };
    });
    if (copy) changed = true;
    return copy ?? content;
  }
  function block(value: unknown): unknown {
    if (!isNode(value)) return value;
    const { content, children } = value;
    let next: Node = value;
    if (Array.isArray(content)) {
      const updated = inline(content);
      if (updated !== content) next = { ...next, content: updated };
    } else if (isNode(content) && Array.isArray(content.rows)) {
      const before: unknown[] = content.rows;
      const rows = before.map((row) => {
        if (!isNode(row) || !Array.isArray(row.cells)) return row;
        const cells: unknown[] = row.cells;
        const updated = cells.map((cell) => {
          if (!isNode(cell)) return inline(cell);
          const inner = inline(cell.content);
          return inner === cell.content ? cell : { ...cell, content: inner };
        });
        return updated.some((cell, i) => cell !== cells[i]) ? { ...row, cells: updated } : row;
      });
      if (rows.some((row, i) => row !== before[i]))
        next = { ...next, content: { ...content, rows } };
    }
    if (Array.isArray(children)) {
      const updated = children.map(block);
      if (updated.some((child, i) => child !== children[i])) next = { ...next, children: updated };
    }
    return next;
  }
  const updated = body.map((value) => block(value) as CommentBody[number]);
  return changed ? updated : body;
}

// An `@` straight after a letter, digit or another `@` is part of something else, such as an
// email address. A letter or digit straight after the name makes it another, longer word.
const BEFORE = /[\p{L}\p{N}_@]$/u;
const AFTER = /^[\p{L}\p{N}_]/u;

/** Whether an `@` typed after `before` may start a mention: not inside a word or an address. */
export function canStartMention(before: string) {
  return !BEFORE.test(before);
}

/** Names that fold alike cannot be told apart in a typed mention. */
export const foldName = (text: string) => text.toLocaleLowerCase('en');

/**
 * Participants a typed `@Name` can only mean one of: names two participants share are left
 * out. Longest name first, so `@Throw Orchestrator` wins over `@Throw`.
 */
export function mentionIndex(mentionables: readonly Mentionable[]): Mentionable[] {
  const byName = new Map<string, Mentionable | null>();
  for (const mentionable of mentionables) {
    const name = mentionable.name.trim();
    if (!name) continue;
    const key = foldName(name);
    const held = byName.get(key);
    if (held === undefined) byName.set(key, { ...mentionable, name });
    else if (held && mentionKey(held) !== mentionKey(mentionable)) byName.set(key, null);
  }
  return [...byName.values()]
    .filter((mentionable) => mentionable !== null)
    .sort((a, b) => b.name.length - a.name.length);
}

/** One typed `@Name` in a run of text, by its offsets in that text. */
export type MentionMatch = { start: number; end: number; mentionable: Mentionable };

/** Every typed `@Name` of a participant in `index` (from `mentionIndex`) in plain text. */
export function findMentions(text: string, index: readonly Mentionable[]): MentionMatch[] {
  const matches: MentionMatch[] = [];
  if (index.length === 0) return matches;
  let from = 0;
  for (;;) {
    const at = text.indexOf('@', from);
    if (at === -1) break;
    from = at + 1;
    if (!canStartMention(text.slice(0, at))) continue;
    for (const mentionable of index) {
      const end = at + 1 + mentionable.name.length;
      // Folded slice by slice: folding the whole text could change its offsets.
      if (foldName(text.slice(at + 1, end)) !== foldName(mentionable.name)) continue;
      if (AFTER.test(text.slice(end))) continue;
      matches.push({ start: at, end, mentionable });
      from = end;
      break;
    }
  }
  return matches;
}

/**
 * Turns typed `@Name`s into mentions, as the server does for Markdown from MCP. Code and link
 * text stay as written, and so does a name `index` does not hold.
 */
export function linkMentions(body: CommentBody, index: readonly Mentionable[]): CommentBody {
  if (index.length === 0) return body;
  function inline(content: unknown): unknown {
    if (!Array.isArray(content)) return content;
    return content.flatMap((item) => {
      if (!isNode(item) || item.type !== 'text' || typeof item.text !== 'string') return [item];
      const styles = isNode(item.styles) ? item.styles : {};
      if (styles.code) return [item];
      const matches = findMentions(item.text, index);
      if (matches.length === 0) return [item];
      const parts: unknown[] = [];
      let at = 0;
      for (const { start, end, mentionable } of matches) {
        if (start > at) parts.push({ ...item, text: item.text.slice(at, start) });
        parts.push(mentionLink(mentionable));
        at = end;
      }
      if (at < item.text.length) parts.push({ ...item, text: item.text.slice(at) });
      return parts;
    });
  }
  function block(value: unknown): unknown {
    if (!isNode(value) || value.type === 'codeBlock') return value;
    const { content, children } = value;
    return {
      ...value,
      ...(Array.isArray(content) ? { content: inline(content) } : {}),
      ...(Array.isArray(children) ? { children: children.map(block) } : {}),
    };
  }
  return body.map((value) => block(value) as CommentBody[number]);
}

/** Whether a comment holds a typed `@` that `linkMentions` might turn into a mention. */
export function mayLinkMentions(body: CommentBody) {
  let found = false;
  eachInline(body, (item) => {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.includes('@'))
      found = true;
  });
  return found;
}

/**
 * A comment's first words on one line, for a reply's quote, with mentions named as `names`
 * knows them now.
 */
export function commentExcerpt(body: CommentBody, max = 140, names?: MentionNames) {
  const blocks: string[] = [];
  function block(value: unknown) {
    if (!isNode(value)) return;
    let text = '';
    const add = (content: unknown) => {
      if (!Array.isArray(content)) return;
      for (const item of content) {
        if (!isNode(item)) continue;
        if (item.type === 'link') {
          const target = parseMentionHref(item.href);
          const name = target && names?.(target);
          text += name ? mentionText(name) : textOf(item.content);
        } else if (typeof item.text === 'string') text += item.text;
      }
      text += ' ';
    };
    const { content } = value;
    if (Array.isArray(content)) add(content);
    else if (isNode(content) && Array.isArray(content.rows))
      for (const row of content.rows)
        if (isNode(row) && Array.isArray(row.cells))
          for (const cell of row.cells) add(isNode(cell) ? cell.content : cell);
    blocks.push(text);
    if (Array.isArray(value.children)) for (const child of value.children) block(child);
  }
  for (const value of body) block(value);
  const text = blocks.join(' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

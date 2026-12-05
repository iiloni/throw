import { z } from 'zod';
import type { CommentBody } from './comments';

/**
 * `@mentions` in comments (docs/data-model.md, "Mentions"). A mention is plain text, `@` and
 * a participant's name as it was when it was written, so Markdown, MCP and older clients read
 * and write it unchanged. Only a name the workspace knows now is a mention: the app draws it
 * as a pill, and the server lists it on the comment for agents and webhooks.
 *
 * Participants are the workspace's members, by their account name, and its agents, by the
 * names of the MCP tokens they connect with. Names can hold spaces (`@Throw Orchestrator`),
 * so a mention is found by matching known names, longest first, never by a pattern alone.
 */

export const mentionKindSchema = z.enum(['person', 'agent']);
export type MentionKind = z.infer<typeof mentionKindSchema>;

/** Someone a comment can mention. */
export const mentionableSchema = z.object({
  kind: mentionKindSchema,
  name: z.string().min(1),
  /** The member's account, for a person. Agents are named by their tokens alone. */
  userId: z.string().nullable(),
});
export type Mentionable = z.infer<typeof mentionableSchema>;

/** `GET /api/workspaces/:id/mentionables`: who a comment in the workspace can mention. */
export const mentionablesResponseSchema = z.object({
  mentionables: z.array(mentionableSchema),
});
export type MentionablesResponse = z.infer<typeof mentionablesResponseSchema>;

/** A mention found in a comment, as the server reports it to agents and webhooks. */
export const commentMentionSchema = mentionableSchema.pick({ kind: true, name: true });
export type CommentMention = z.infer<typeof commentMentionSchema>;

/** One `@Name` in a run of text, by its offsets in that text. */
export type MentionMatch = {
  /** Offset of the `@`. */
  start: number;
  /** Offset just past the name. */
  end: number;
  mentionable: Mentionable;
};

// An `@` straight after a letter, digit or another `@` is part of something else, such as an
// email address. A letter or digit straight after the name makes it another, longer word.
const BEFORE = /[\p{L}\p{N}_@]$/u;
const AFTER = /^[\p{L}\p{N}_]/u;

/** Whether an `@` typed after `before` may start a mention: not inside a word or an address. */
export function canStartMention(before: string) {
  return !BEFORE.test(before);
}

/** The text a picked participant is written as. */
export const mentionText = (name: string) => `@${name}`;

const fold = (text: string) => text.toLocaleLowerCase('en');

/**
 * Participants with usable names, one per name (a person before an agent of the same name),
 * longest name first so `@Throw Orchestrator` wins over `@Throw`.
 */
export function mentionIndex(mentionables: readonly Mentionable[]): Mentionable[] {
  const byName = new Map<string, Mentionable>();
  for (const mentionable of mentionables) {
    const name = mentionable.name.trim();
    if (!name) continue;
    const key = fold(name);
    const held = byName.get(key);
    if (!held || (held.kind === 'agent' && mentionable.kind === 'person'))
      byName.set(key, { ...mentionable, name });
  }
  return [...byName.values()].sort((a, b) => b.name.length - a.name.length);
}

/** Every mention of a known participant in `text`. `index` comes from `mentionIndex`. */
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
      if (fold(text.slice(at + 1, end)) !== fold(mentionable.name)) continue;
      if (AFTER.test(text.slice(end))) continue;
      matches.push({ start: at, end, mentionable });
      from = end;
      break;
    }
  }
  return matches;
}

/** A stretch of text: plain, or a mention, each kept as it was written. */
export type MentionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'mention'; text: string; mentionable: Mentionable };

/** Splits plain text into text and mentions of the participants in `index`. */
export function splitMentions(text: string, index: readonly Mentionable[]): MentionSegment[] {
  const segments: MentionSegment[] = [];
  let at = 0;
  for (const match of findMentions(text, index)) {
    if (match.start > at) segments.push({ kind: 'text', text: text.slice(at, match.start) });
    segments.push({
      kind: 'mention',
      text: text.slice(match.start, match.end),
      mentionable: match.mentionable,
    });
    at = match.end;
  }
  if (at < text.length || segments.length === 0)
    segments.push({ kind: 'text', text: text.slice(at) });
  return segments;
}

type Node = Record<string, unknown>;
const isNode = (value: unknown): value is Node =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A comment's text, one string per text block, leaving out code (which is about its
 * characters) and link labels (which already go somewhere), as the app's editor does.
 */
export function commentTextBlocks(body: CommentBody): string[] {
  const blocks: string[] = [];
  function inline(content: unknown): string {
    if (!Array.isArray(content)) return '';
    let text = '';
    for (const item of content) {
      if (!isNode(item)) continue;
      const styles = isNode(item.styles) ? item.styles : {};
      if (item.type === 'text' && typeof item.text === 'string' && !styles.code) text += item.text;
      // A barrier: a mention never runs through a link, code or a hard break.
      else text += '\n';
    }
    return text;
  }
  function visit(block: unknown) {
    if (!isNode(block)) return;
    if (block.type !== 'codeBlock') {
      const { content } = block;
      if (Array.isArray(content)) blocks.push(inline(content));
      else if (isNode(content) && Array.isArray(content.rows))
        for (const row of content.rows)
          if (isNode(row) && Array.isArray(row.cells))
            for (const cell of row.cells) blocks.push(inline(isNode(cell) ? cell.content : cell));
    }
    if (Array.isArray(block.children)) for (const child of block.children) visit(child);
  }
  for (const block of body) visit(block);
  return blocks;
}

/** The participants a comment mentions, once each, in the order first mentioned. */
export function commentMentions(
  body: CommentBody,
  index: readonly Mentionable[],
): CommentMention[] {
  const seen = new Set<string>();
  const mentions: CommentMention[] = [];
  for (const text of commentTextBlocks(body))
    for (const { mentionable } of findMentions(text, index)) {
      const key = fold(mentionable.name);
      if (seen.has(key)) continue;
      seen.add(key);
      mentions.push({ kind: mentionable.kind, name: mentionable.name });
    }
  return mentions;
}

/** A comment's first words on one line, for a reply's quote. */
export function commentExcerpt(body: CommentBody, max = 140) {
  const text = commentTextBlocks(body).join(' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

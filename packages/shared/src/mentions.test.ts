import { describe, expect, it } from 'vitest';
import { createCommentSchema } from './comments';
import {
  canStartMention,
  commentExcerpt,
  commentMentions,
  findMentions,
  linkMentions,
  type Mentionable,
  mayLinkMentions,
  mentionHref,
  mentionIndex,
  mentionLink,
  mentionNames,
  parseMentionHref,
  withMentionNames,
} from './mentions';

const person = (name: string, id = name.toLowerCase()): Mentionable => ({
  kind: 'person',
  id,
  name,
  connected: true,
});
const agent = (name: string, id = `agent-${name.toLowerCase()}`): Mentionable => ({
  kind: 'agent',
  id,
  name,
  connected: true,
});
const itai = person('Itai');
const orchestrator = agent('Throw Orchestrator');
const index = mentionIndex([itai, agent('Throw'), orchestrator, agent('T3 Code (laptop)')]);
const names = (text: string) =>
  findMentions(text, index).map(({ mentionable }) => mentionable.name);
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const text = (value: string, styles: Record<string, boolean> = {}) => ({
  type: 'text',
  text: value,
  styles,
});

describe('mention links', () => {
  it('round-trips who a link mentions, and ignores other links', () => {
    const href = mentionHref({ kind: 'person', id: 'a:b/c' });
    expect(href).toBe('throw-mention:person:a%3Ab%2Fc');
    expect(parseMentionHref(href)).toEqual({ kind: 'person', id: 'a:b/c' });
    for (const other of [
      'https://example.com',
      'throw-mention:robot:x',
      'throw-mention:agent:',
      'throw-mention:agent:a:b',
      'throw-mention:agent:%E0%A4%A',
      42,
    ])
      expect(parseMentionHref(other)).toBeNull();
  });
});

describe('commentMentions', () => {
  it('lists each participant once by id, named as they are now or as written', () => {
    const body = [
      paragraph(text('cc '), mentionLink({ ...orchestrator, name: 'Old name' }), text(' and ')),
      paragraph({ type: 'link', href: 'https://x.dev', content: [text('@Itai')] }),
      {
        type: 'table',
        content: {
          type: 'tableContent',
          rows: [{ cells: [[mentionLink({ kind: 'person', id: 'gone', name: 'Former' })]] }],
        },
      },
      { type: 'quote', content: [], children: [paragraph(mentionLink(orchestrator))] },
    ];
    expect(commentMentions(body, mentionNames([orchestrator]))).toEqual([
      { kind: 'agent', id: orchestrator.id, name: 'Throw Orchestrator' },
      { kind: 'person', id: 'gone', name: 'Former' },
    ]);
    expect(commentMentions(body)[0]).toMatchObject({ name: 'Old name' });
  });
});

describe('withMentionNames', () => {
  it('shows each mention with its name now, keeping the body when nothing changed', () => {
    const renamed = { ...itai, name: 'Itai L' };
    const body = [paragraph(text('hi '), mentionLink(itai), text('!'))];
    const shown = withMentionNames(body, mentionNames([renamed]));
    expect(shown).toEqual([paragraph(text('hi '), mentionLink(renamed), text('!'))]);
    expect(withMentionNames(shown, mentionNames([renamed]))).toBe(shown);
    expect(withMentionNames(body, mentionNames([]))).toBe(body);
  });
});

describe('typed mentions', () => {
  it('matches known names, whole and in any case, preferring the longest', () => {
    expect(names('@Itai and @throw orchestrator, then @Throw.')).toEqual([
      'Itai',
      'Throw Orchestrator',
      'Throw',
    ]);
    expect(findMentions('hi @Itai!', index)[0]).toMatchObject({ start: 3, end: 8 });
    expect(names('ask @T3 Code (laptop) now')).toEqual(['T3 Code (laptop)']);
  });

  it('leaves addresses, longer words, unknown and shared names alone', () => {
    expect(names('mail itai@Itai.dev or @@Itai')).toEqual([]);
    expect(names('@Itaiko @Throwing @Nobody')).toEqual([]);
    expect(names('(@Itai)')).toEqual(['Itai']);
    expect(findMentions('@Itai', [])).toEqual([]);
    // Two participants of one name: neither is meant.
    expect(mentionIndex([agent('Claude', 'a'), agent('claude', 'b'), itai])).toEqual([itai]);
    expect(mentionIndex([agent('Sam', 'a'), agent(' ', 'b'), agent('Sam', 'a')])).toEqual([
      agent('Sam', 'a'),
    ]);
  });

  it('starts only where a mention could', () => {
    expect(canStartMention('')).toBe(true);
    expect(canStartMention('hi ')).toBe(true);
    expect(canStartMention('(')).toBe(true);
    expect(canStartMention('mail')).toBe(false);
    expect(canStartMention('@')).toBe(false);
  });

  it('turns typed names into mentions, outside code and links', () => {
    const body = [
      paragraph(text('Done, @Itai. Ask @throw orchestrator', { bold: true }), text(' or `@Throw`')),
      paragraph(text('@Throw', { code: true })),
      { type: 'codeBlock', content: [text('@Itai')] },
      paragraph({ type: 'link', href: 'https://x.dev', content: [text('@Itai')] }),
    ];
    expect(mayLinkMentions(body)).toBe(true);
    expect(mayLinkMentions([paragraph(mentionLink(itai))])).toBe(false);
    const linked = linkMentions(body, index);
    expect(linked[0]).toEqual(
      paragraph(
        text('Done, ', { bold: true }),
        mentionLink(itai),
        text('. Ask ', { bold: true }),
        mentionLink(orchestrator),
        text(' or `'),
        mentionLink(agent('Throw')),
        text('`'),
      ),
    );
    expect(linked.slice(1)).toEqual(body.slice(1));
    expect(commentMentions(linked).map(({ name }) => name)).toEqual([
      'Itai',
      'Throw Orchestrator',
      'Throw',
    ]);
  });
});

describe('commentExcerpt', () => {
  it('puts the start of a comment on one line, with mentions named now', () => {
    expect(commentExcerpt([paragraph(text('One\nline')), paragraph(text('  two '))])).toBe(
      'One line two',
    );
    expect(commentExcerpt([paragraph(text('x'.repeat(30)))], 10)).toBe(`${'x'.repeat(9)}…`);
    const body = [
      paragraph(mentionLink({ ...itai, name: 'Old' }), text(' see '), {
        type: 'link',
        href: 'https://x.dev',
        content: [text('the docs')],
      }),
    ];
    expect(commentExcerpt(body)).toBe('@Old see the docs');
    expect(commentExcerpt(body, 140, mentionNames([itai]))).toBe('@Itai see the docs');
  });
});

describe('createCommentSchema', () => {
  it('takes an optional reply target and nothing else new', () => {
    const base = { id: crypto.randomUUID(), taskId: crypto.randomUUID(), body: [paragraph()] };
    expect(createCommentSchema.parse(base)).toEqual(base);
    const replyToId = crypto.randomUUID();
    expect(createCommentSchema.parse({ ...base, replyToId })).toEqual({ ...base, replyToId });
    expect(() => createCommentSchema.parse({ ...base, replyToId: 'x' })).toThrow();
    expect(() => createCommentSchema.parse({ ...base, mentions: [] })).toThrow();
  });
});

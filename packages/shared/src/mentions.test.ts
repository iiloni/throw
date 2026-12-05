import { describe, expect, it } from 'vitest';
import { createCommentSchema } from './comments';
import {
  canStartMention,
  commentExcerpt,
  commentMentions,
  findMentions,
  type Mentionable,
  mentionIndex,
  splitMentions,
} from './mentions';

const person = (name: string, userId = name.toLowerCase()): Mentionable => ({
  kind: 'person',
  name,
  userId,
});
const agent = (name: string): Mentionable => ({ kind: 'agent', name, userId: null });
const index = mentionIndex([
  person('Itai'),
  agent('Throw'),
  agent('Throw Orchestrator'),
  agent('T3 Code (laptop)'),
]);
const names = (text: string) =>
  findMentions(text, index).map(({ mentionable }) => mentionable.name);
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content });
const text = (value: string, styles: Record<string, boolean> = {}) => ({
  type: 'text',
  text: value,
  styles,
});

describe('mentionIndex', () => {
  it('keeps one participant per name, a person first, longest name first', () => {
    expect(
      mentionIndex([agent('Sam'), person('sam', 'u1'), agent(' '), agent('Throw Orchestrator')]),
    ).toEqual([agent('Throw Orchestrator'), person('sam', 'u1')]);
  });
});

describe('findMentions', () => {
  it('matches known names, whole and in any case, preferring the longest', () => {
    expect(names('@Itai and @throw orchestrator, then @Throw.')).toEqual([
      'Itai',
      'Throw Orchestrator',
      'Throw',
    ]);
    expect(findMentions('hi @Itai!', index)[0]).toMatchObject({ start: 3, end: 8 });
    expect(names('ask @T3 Code (laptop) now')).toEqual(['T3 Code (laptop)']);
  });

  it('leaves addresses, longer words and unknown names alone', () => {
    expect(names('mail itai@Itai.dev or @@Itai')).toEqual([]);
    expect(names('@Itaiko @Throwing @Nobody')).toEqual([]);
    expect(names('(@Itai)')).toEqual(['Itai']);
    expect(findMentions('@Itai', [])).toEqual([]);
  });

  it('starts only where a mention could', () => {
    expect(canStartMention('')).toBe(true);
    expect(canStartMention('hi ')).toBe(true);
    expect(canStartMention('(')).toBe(true);
    expect(canStartMention('mail')).toBe(false);
    expect(canStartMention('@')).toBe(false);
  });
});

describe('splitMentions', () => {
  it('keeps the text as written around each mention', () => {
    expect(splitMentions('ping @throw orchestrator now', index)).toEqual([
      { kind: 'text', text: 'ping ' },
      { kind: 'mention', text: '@throw orchestrator', mentionable: agent('Throw Orchestrator') },
      { kind: 'text', text: ' now' },
    ]);
    expect(splitMentions('', index)).toEqual([{ kind: 'text', text: '' }]);
  });
});

describe('commentMentions', () => {
  it('lists each participant once, skipping code and links, across styled runs', () => {
    const body = [
      paragraph(text('@Throw '), text('Orchestrator', { bold: true }), text(' and @Itai')),
      paragraph(text('@Itai again, not '), text('@Throw', { code: true })),
      { type: 'codeBlock', content: [text('@T3 Code (laptop)')] },
      paragraph({ type: 'link', href: 'https://x.dev', content: [text('@Throw')] }),
      {
        type: 'table',
        content: { type: 'tableContent', rows: [{ cells: [[text('cc @T3 Code (laptop)')]] }] },
      },
    ];
    expect(commentMentions(body, index)).toEqual([
      { kind: 'agent', name: 'Throw Orchestrator' },
      { kind: 'person', name: 'Itai' },
      { kind: 'agent', name: 'T3 Code (laptop)' },
    ]);
  });
});

describe('commentExcerpt', () => {
  it('puts the start of a comment on one line', () => {
    expect(commentExcerpt([paragraph(text('One\nline')), paragraph(text('  two '))])).toBe(
      'One line two',
    );
    expect(commentExcerpt([paragraph(text('x'.repeat(30)))], 10)).toBe(`${'x'.repeat(9)}…`);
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

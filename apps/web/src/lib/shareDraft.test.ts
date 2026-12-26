import { describe, expect, it } from 'vitest';
import { plainDescription, shareDraft, titleForFiles } from './shareDraft';

const link = 'https://example.com/a/page?x=1#part';
const draft = (sent: { title?: string; text?: string; url?: string }) => {
  const { title, notes } = shareDraft({
    id: 'share',
    title: '',
    text: '',
    url: '',
    userId: null,
    complete: false,
    ...sent,
  });
  return { title, notes };
};

describe('a share’s title and description', () => {
  it.each([
    ['a page with its title', { title: 'Example', text: link }, 'Example', link],
    ['a page in fields of its own', { title: 'Example', url: link }, 'Example', link],
    ['only a link', { text: link }, link, link],
    ['only a link, in its own field', { url: link }, link, link],
    ['words', { text: 'Buy milk' }, 'Buy milk', ''],
    ['several lines', { text: 'Buy\n\nMilk\nEggs' }, 'Buy', 'Milk\nEggs'],
    ['words that end with a link', { text: `Look at this: ${link}` }, 'Look at this', link],
    [
      'words around a link',
      { text: `See ${link} for more\nToday` },
      `See ${link} for more`,
      `${link}\nToday`,
    ],
    ['a quote and its page', { text: `"Some words"\n ${link}` }, '"Some words"', link],
    [
      'a title repeated in the text',
      { title: 'Example', text: `Example\n${link}` },
      'Example',
      link,
    ],
    [
      'the same link twice',
      { title: 'Example', text: `Read ${link}`, url: link },
      'Example',
      `Read ${link}`,
    ],
    ['a link sent as the title', { title: link, text: link }, link, link],
    ['a title over lines', { title: 'One\n  two' }, 'One two', ''],
    [
      'a longer link than the one in the text',
      { text: `${link}2`, url: link },
      `${link}2`,
      `${link}2\n${link}`,
    ],
    ['an address that is not a web one', { title: 'Here', url: 'geo:1,2' }, 'Here', 'geo:1,2'],
  ])('%s', (_, sent, title, notes) => {
    expect(draft(sent)).toEqual({ title, notes });
  });

  it('shortens a long first line to a title, and keeps all of it below', () => {
    const line = 'many words '.repeat(100).trim();
    const { title, notes } = draft({ text: `${line}\nThe end` });
    expect(title.length).toBeLessThanOrEqual(500);
    expect(title).toMatch(/(many|words)…$/);
    expect(notes).toBe(`${line}\nThe end`);
  });

  it('shortens a long link to a title, and keeps all of it below', () => {
    const long = `https://example.com/${'x'.repeat(900)}`;
    const { title, notes } = draft({ text: long });
    expect(title).toHaveLength(500);
    expect(notes).toBe(long);
  });
});

describe('the description', () => {
  it('has a paragraph per line, with only web addresses as links', () => {
    expect(plainDescription(`# <b>Not</b> markup\n\n[x](javascript:alert(1)) ${link}.`)).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: '# <b>Not</b> markup', styles: {} }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: '[x](javascript:alert(1)) ', styles: {} },
          { type: 'link', href: link, content: [{ type: 'text', text: link, styles: {} }] },
          { type: 'text', text: '.', styles: {} },
        ],
      },
    ]);
  });

  it('is none without words', () => {
    expect(plainDescription(' \n ')).toBeNull();
  });
});

describe('the title of a share that is only files', () => {
  const named = (name: string, type = 'image/jpeg') => ({ name, type });
  it.each([
    ['nothing', [], ''],
    ['one, without its extension', [named('Beach day.jpg')], 'Beach day'],
    ['a name that is all extension', [named('.env', '')], '.env'],
    ['a dot in a sentence', [named('v1. The plan')], 'v1. The plan'],
    ['several of a kind', [named('a.jpg'), named('b.png', 'image/png')], '2 images'],
    ['several kinds', [named('a.jpg'), named('b.mp4', 'video/mp4')], '2 files'],
  ])('%s', (_, files, expected) => {
    expect(titleForFiles(files)).toBe(expected);
  });
});

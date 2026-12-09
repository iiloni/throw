import { describe, expect, it } from 'vitest';
import {
  draftLinks,
  extractLinks,
  extractTextLinks,
  findBareUrls,
  linkDomain,
  linkPreviewSchema,
  MAX_TASK_LINKS,
  normalizeUrl,
  refreshLinkPreviewSchema,
  requestLinkPreviewsSchema,
  taskLinks,
} from './links';

const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content, children: [] });
const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const link = (href: string, label = href) => ({ type: 'link', href, content: [text(label)] });

describe('normalizeUrl', () => {
  it('keeps absolute web addresses without their fragment', () => {
    expect(normalizeUrl(' https://Example.com/a?b=1#top ')).toBe('https://example.com/a?b=1');
    expect(normalizeUrl('http://example.com')).toBe('http://example.com/');
  });

  it('refuses other schemes, local names, credentials and junk', () => {
    expect(normalizeUrl('mailto:a@example.com')).toBeNull();
    expect(normalizeUrl('throw-mention:user:abc')).toBeNull();
    expect(normalizeUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeUrl('/relative')).toBeNull();
    expect(normalizeUrl('http://localhost:3000/')).toBeNull();
    expect(normalizeUrl('https://user:secret@example.com/')).toBeNull();
    expect(normalizeUrl('https://user@example.com/')).toBeNull();
    expect(normalizeUrl(`https://example.com/${'a'.repeat(2100)}`)).toBeNull();
    expect(normalizeUrl('not a url')).toBeNull();
  });
});

describe('findBareUrls', () => {
  it('leaves sentence punctuation out and keeps balanced parentheses', () => {
    expect(
      findBareUrls('See https://example.com/a. Or (https://en.wikipedia.org/wiki/A_(b)).').map(
        (found) => found.url,
      ),
    ).toEqual(['https://example.com/a', 'https://en.wikipedia.org/wiki/A_(b)']);
  });
});

describe('extractLinks', () => {
  it('reads link marks and bare addresses in reading order, each once', () => {
    const blocks = [
      paragraph(text('First https://one.example/x then '), link('https://two.example/#a')),
      {
        type: 'bulletListItem',
        content: [link('https://two.example/#b', 'again')],
        children: [paragraph(text('nested https://three.example'))],
      },
    ];
    expect(extractLinks(blocks)).toEqual([
      { url: 'https://one.example/x', href: 'https://one.example/x' },
      { url: 'https://two.example/', href: 'https://two.example/#a' },
      { url: 'https://three.example/', href: 'https://three.example' },
    ]);
  });

  it('leaves out mentions, other schemes and credentials', () => {
    const blocks = [
      paragraph(
        link('throw-mention:user:abc', '@Ada'),
        link('mailto:ada@example.com'),
        link('https://ada:pw@example.com/'),
        text(' and #THR-12'),
      ),
    ];
    expect(extractLinks(blocks)).toEqual([]);
  });

  it('leaves out addresses written as code, but not links marked in it', () => {
    const blocks = [
      paragraph(text('Run '), {
        type: 'text',
        text: 'curl https://api.example/v1',
        styles: { code: true },
      }),
      { type: 'codeBlock', content: [text('GET https://block.example/')], children: [] },
      paragraph(link('https://marked.example/')),
    ];
    expect(extractLinks(blocks).map((l) => l.url)).toEqual(['https://marked.example/']);
  });

  it('reads table cells and tolerates malformed documents', () => {
    const table = {
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          { cells: [[link('https://cell.example/')], { content: [text('https://b.example')] }] },
        ],
      },
      children: [],
    };
    expect(extractLinks([table, null, 'x', { content: 5 }]).map((l) => l.url)).toEqual([
      'https://cell.example/',
      'https://b.example/',
    ]);
    expect(extractLinks(null)).toEqual([]);
  });
});

describe('extractTextLinks', () => {
  it('reads Markdown targets and bare addresses in order', () => {
    expect(
      extractTextLinks(
        'Start https://a.example/1, [docs](https://b.example/docs "Docs") and <https://c.example/>.\n[again](https://a.example/1#x)',
      ).map((found) => found.url),
    ).toEqual(['https://a.example/1', 'https://b.example/docs', 'https://c.example/']);
  });

  it('keeps parentheses in Markdown targets', () => {
    expect(extractTextLinks('[w](https://en.wikipedia.org/wiki/A_(b))')).toEqual([
      { url: 'https://en.wikipedia.org/wiki/A_(b)', href: 'https://en.wikipedia.org/wiki/A_(b)' },
    ]);
  });
});

describe('taskLinks', () => {
  it('takes the description first, then comments, each link once, up to the limit', () => {
    const description = [paragraph(link('https://a.example/'))];
    const comments = [
      [paragraph(text('https://b.example/ and https://a.example/#again'))],
      null,
      Array.from({ length: MAX_TASK_LINKS + 5 }, (_, i) =>
        paragraph(link(`https://${i}.example/`)),
      ),
    ];
    const links = taskLinks(description, comments);
    expect(links).toHaveLength(MAX_TASK_LINKS);
    expect(links.slice(0, 3).map((l) => l.url)).toEqual([
      'https://a.example/',
      'https://b.example/',
      'https://0.example/',
    ]);
  });
});

describe('draftLinks', () => {
  it('leaves out an address that may still be being typed, unless it was saved', () => {
    const saved = [paragraph(text('Old https://kept.example/end'))];
    const draft = [
      paragraph(text('Old https://kept.example/end')),
      paragraph(text('Done https://done.example/ and '), link('https://marked.example/')),
      paragraph(text('Typing https://exam.ple')),
    ];
    expect(draftLinks(draft, saved).map((l) => l.url)).toEqual([
      'https://kept.example/end',
      'https://done.example/',
      'https://marked.example/',
    ]);
    expect(extractLinks(draft).map((l) => l.url)).toContain('https://exam.ple/');
  });

  it('stand in for the description in a task’s links', () => {
    const saved = [paragraph(link('https://gone.example/'))];
    const draft = [paragraph(link('https://new.example/'))];
    const comments = [[paragraph(text('see https://comment.example/'))]];
    expect(taskLinks(saved, comments, { draft }).map((l) => l.url)).toEqual([
      'https://new.example/',
      'https://comment.example/',
    ]);
  });
});

describe('linkDomain', () => {
  it('drops www', () => {
    expect(linkDomain('https://www.example.com/a')).toBe('example.com');
    expect(linkDomain('nope')).toBe('nope');
  });
});

describe('schemas', () => {
  it('parse a synced preview and a refresh request', () => {
    const row = {
      workspaceId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
      url: 'https://example.com/',
      status: 'ready',
      title: 'Example',
      description: null,
      siteName: null,
      imageHash: 'a'.repeat(64),
      imageWidth: 720,
      imageHeight: 377,
      iconHash: null,
      hue: 250,
      fetchedAt: '2026-12-08T10:00:00.000Z',
    };
    expect(linkPreviewSchema.parse(row)).toEqual(row);
    expect(linkPreviewSchema.safeParse({ ...row, imageHash: 'nope' }).success).toBe(false);
    expect(
      refreshLinkPreviewSchema.safeParse({ workspaceId: row.workspaceId, url: row.url }).success,
    ).toBe(true);
    expect(
      requestLinkPreviewsSchema.safeParse({ workspaceId: row.workspaceId, urls: [] }).success,
    ).toBe(false);
  });
});

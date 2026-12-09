import type { Comment, LinkPreview } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ refresh: vi.fn(), toast: vi.fn() }));
vi.mock('sonner', () => ({ toast: fake.toast }));
vi.mock('./api', () => ({ api: { refreshLinkPreview: fake.refresh } }));
vi.mock('./collections', () => ({ useLinkPreviews: vi.fn(), useTaskComments: vi.fn() }));

const { CompatibilityError } = await import('./compatibility');
const {
  assetUrl,
  githubItemKey,
  linkTitle,
  refreshLinkPreview,
  resolveTaskLinks,
  withoutGithubLinks,
} = await import('./linkPreviews');

afterEach(() => {
  fake.refresh.mockReset();
  fake.toast.mockReset();
});

const text = (value: string) => ({ type: 'text', text: value, styles: {} });
const doc = (value: string) => [{ type: 'paragraph', content: [text(value)], children: [] }];
const comment = (id: string, body: string, createdAt: string | null): Comment => ({
  id,
  workspaceId: 'w',
  projectId: 'p',
  taskId: 't',
  userId: 'u',
  viaTokenName: null,
  replyToId: null,
  body: doc(body),
  createdAt,
  editedAt: null,
});
const preview = (url: string, values: Partial<LinkPreview> = {}): LinkPreview => ({
  workspaceId: 'w',
  url,
  status: 'ready',
  title: null,
  description: null,
  siteName: null,
  imageHash: null,
  imageWidth: null,
  imageHeight: null,
  iconHash: null,
  hue: null,
  fetchedAt: null,
  ...values,
});

describe('githubItemKey', () => {
  it('names the repository and number of any page of a pull request or issue', () => {
    expect(githubItemKey('https://github.com/Iiloni/Throw/pull/12')).toBe('iiloni/throw#12');
    expect(githubItemKey('https://www.github.com/iiloni/throw/pull/12/files')).toBe(
      'iiloni/throw#12',
    );
    expect(githubItemKey('https://github.com/iiloni/throw/issues/12')).toBe('iiloni/throw#12');
  });

  it('gives null for other GitHub pages and other sites', () => {
    expect(githubItemKey('https://github.com/iiloni/throw')).toBeNull();
    expect(githubItemKey('https://github.com/iiloni/throw/pulls')).toBeNull();
    expect(githubItemKey('https://gitlab.com/iiloni/throw/pull/12')).toBeNull();
    expect(githubItemKey('nope')).toBeNull();
  });
});

describe('withoutGithubLinks', () => {
  it('leaves out the pull requests and issues the task already links', () => {
    const links = [
      { url: 'https://github.com/iiloni/throw/pull/12', href: '' },
      { url: 'https://github.com/iiloni/throw/pull/12/files', href: '' },
      { url: 'https://github.com/iiloni/throw/issues/13', href: '' },
      { url: 'https://example.com/', href: '' },
    ];
    expect(
      withoutGithubLinks(links, [{ repo: 'iiloni/throw', number: 12 }]).map((link) => link.url),
    ).toEqual(['https://github.com/iiloni/throw/issues/13', 'https://example.com/']);
  });
});

describe('resolveTaskLinks', () => {
  it('reads the description, then comments as written, each with its preview', () => {
    const previews = new Map([
      ['https://b.example/', preview('https://b.example/', { title: 'B' })],
    ]);
    const links = resolveTaskLinks(
      doc('See https://a.example/'),
      [
        comment('2', 'Later https://c.example/', null),
        comment(
          '1',
          'First https://b.example/ and https://github.com/o/r/pull/4',
          '2026-12-01T00:00:00Z',
        ),
      ],
      previews,
      [{ repo: 'o/r', number: 4 }],
    );
    expect(links.map((link) => link.url)).toEqual([
      'https://a.example/',
      'https://b.example/',
      'https://c.example/',
    ]);
    expect(links[0]?.preview).toBeUndefined();
    expect(links[1]?.preview?.title).toBe('B');
  });
});

describe('linkTitle', () => {
  it('uses the page title, or the address without its scheme', () => {
    expect(
      linkTitle({ url: 'https://x.example/', href: '', preview: preview('', { title: 'X' }) }),
    ).toBe('X');
    expect(linkTitle({ url: 'https://www.x.example/a%20b', href: '', preview: undefined })).toBe(
      'x.example/a b',
    );
    expect(linkTitle({ url: 'https://x.example/', href: '', preview: undefined })).toBe(
      'x.example',
    );
  });
});

describe('refreshLinkPreview', () => {
  it('asks the server, and says when it could not', async () => {
    fake.refresh.mockResolvedValueOnce({ txid: 1 });
    await refreshLinkPreview('w', 'https://x.example/');
    expect(fake.refresh).toHaveBeenCalledWith({ workspaceId: 'w', url: 'https://x.example/' });
    expect(fake.toast).not.toHaveBeenCalled();

    fake.refresh.mockRejectedValueOnce(new Error('offline'));
    await refreshLinkPreview('w', 'https://x.example/');
    expect(fake.toast).toHaveBeenLastCalledWith('Could not refresh the preview');

    fake.refresh.mockRejectedValueOnce(new CompatibilityError('server-too-old'));
    await refreshLinkPreview('w', 'https://x.example/');
    expect(fake.toast).toHaveBeenLastCalledWith('Update the server to refresh previews');
  });
});

it('loads assets from the server', () => {
  expect(assetUrl('ab')).toMatch(/\/api\/link-previews\/assets\/ab$/);
});

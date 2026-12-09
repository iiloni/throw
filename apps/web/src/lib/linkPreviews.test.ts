import type { Comment, LinkPreview } from '@throw/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  refresh: vi.fn(),
  request: vi.fn(),
  toast: vi.fn(),
  supported: true,
}));
vi.mock('sonner', () => ({ toast: fake.toast }));
vi.mock('./api', () => ({
  api: { refreshLinkPreview: fake.refresh, requestLinkPreviews: fake.request },
}));
vi.mock('./collections', () => ({ useLinkPreviews: vi.fn(), useTaskComments: vi.fn() }));

vi.mock('./compatibility', async (original) => ({
  ...(await original<typeof import('./compatibility')>()),
  useLinkPreviewsSupport: () => fake.supported,
}));

const { renderHook } = await import('@testing-library/react');
const { CompatibilityError } = await import('./compatibility');
const {
  assetUrl,
  githubItemKey,
  linkTitle,
  PREVIEW_REQUEST_DELAY_MS,
  refreshLinkPreview,
  resolveTaskLinks,
  useRequestMissingPreviews,
  withoutGithubLinks,
} = await import('./linkPreviews');

afterEach(() => {
  vi.useRealTimers();
  fake.supported = true;
  fake.request.mockReset();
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

describe('resolveTaskLinks with a draft', () => {
  it('reads the draft in place of the saved description', () => {
    const links = resolveTaskLinks(
      doc('saved https://saved.example/ ok'),
      [],
      new Map(),
      [],
      doc('draft https://draft.example/ and typing https://drafting.exam'),
    );
    expect(links.map((link) => link.url)).toEqual(['https://draft.example/']);
  });
});

describe('useRequestMissingPreviews', () => {
  const resolved = (url: string, value?: LinkPreview) => ({ url, href: url, preview: value });

  it('asks once typing pauses, for links without a preview, once each', async () => {
    vi.useFakeTimers();
    fake.request.mockResolvedValue({ queued: [] });
    const { rerender } = renderHook(({ links }) => useRequestMissingPreviews('w1', links), {
      initialProps: {
        links: [resolved('https://a.example/'), resolved('https://b.example/', preview('b'))],
      },
    });
    // Another change before the pause ends starts the wait again.
    rerender({ links: [resolved('https://a.example/'), resolved('https://c.example/')] });
    vi.advanceTimersByTime(PREVIEW_REQUEST_DELAY_MS - 1);
    expect(fake.request).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fake.request).toHaveBeenCalledExactlyOnceWith({
      workspaceId: 'w1',
      urls: ['https://a.example/', 'https://c.example/'],
    });
    rerender({ links: [resolved('https://c.example/'), resolved('https://a.example/')] });
    vi.advanceTimersByTime(PREVIEW_REQUEST_DELAY_MS);
    expect(fake.request).toHaveBeenCalledTimes(1);
  });

  it('asks again after a request fails, and never on an older server', async () => {
    vi.useFakeTimers();
    fake.request.mockRejectedValueOnce(new Error('offline'));
    const { rerender } = renderHook(({ links }) => useRequestMissingPreviews('w2', links), {
      initialProps: { links: [resolved('https://d.example/')] },
    });
    await vi.advanceTimersByTimeAsync(PREVIEW_REQUEST_DELAY_MS);
    expect(fake.request).toHaveBeenCalledTimes(1);
    fake.request.mockResolvedValue({ queued: [] });
    rerender({ links: [resolved('https://d.example/'), resolved('https://e.example/')] });
    await vi.advanceTimersByTimeAsync(PREVIEW_REQUEST_DELAY_MS);
    expect(fake.request).toHaveBeenLastCalledWith({
      workspaceId: 'w2',
      urls: ['https://d.example/', 'https://e.example/'],
    });

    fake.supported = false;
    fake.request.mockClear();
    renderHook(() => useRequestMissingPreviews('w3', [resolved('https://f.example/')]));
    await vi.advanceTimersByTimeAsync(PREVIEW_REQUEST_DELAY_MS);
    expect(fake.request).not.toHaveBeenCalled();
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

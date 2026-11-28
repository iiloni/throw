import { afterEach, expect, it, vi } from 'vitest';
import { GithubApi, GithubApiError } from './api';

afterEach(() => vi.unstubAllGlobals());

function github(respond: (url: string) => Response | Promise<Response>) {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => respond(url));
  vi.stubGlobal('fetch', fetcher);
  return { api: new GithubApi('acme/app', 'secret', new AbortController().signal), fetcher };
}
const page = (items: unknown[], next = false) =>
  Response.json(items, { headers: next ? { Link: '<https://x>; rel="next"' } : {} });

it('reads pages until GitHub has no more', async () => {
  const { api, fetcher } = github((url) => page([url.slice(-1)], url.endsWith('page=1')));
  expect(await api.list('pulls?state=all', 5)).toEqual({ items: ['1', '2'], truncated: false });
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://api.github.com/repos/acme/app/pulls?state=all&per_page=100&page=1',
    'https://api.github.com/repos/acme/app/pulls?state=all&per_page=100&page=2',
  ]);
  expect(fetcher.mock.calls[0]![1]).toMatchObject({
    headers: { Authorization: 'Bearer secret' },
    redirect: 'manual',
  });
});

it('says a list is cut short by its bound or a later failure, and fails on its first page', async () => {
  const bounded = github(() => page([1], true));
  expect(await bounded.api.list('releases', 2)).toEqual({ items: [1, 1], truncated: true });
  const failing = github((url) =>
    url.endsWith('page=1') ? page([1], true) : new Response(null, { status: 500 }),
  );
  expect(await failing.api.list('releases', 3)).toEqual({ items: [1], truncated: true });
  const broken = github(() => Promise.reject(new TypeError('offline')));
  await expect(broken.api.list('releases', 3)).rejects.toMatchObject({ status: 502 });
  const odd = github(() => Response.json({ not: 'a list' }));
  await expect(odd.api.list('releases', 3)).rejects.toMatchObject({ status: 502 });
});

it.each([
  [401, 422, /refused the access token/],
  [403, 422, /cannot read this repository/],
  [404, 422, /cannot read this repository/],
  [301, 422, /has moved/],
  [503, 502, /error \(503\)/],
])('explains a %i', async (status, expected, message) => {
  const { api } = github(() => new Response(status === 301 ? null : '{}', { status }));
  const error = await api.list('pulls?state=all', 1).catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(GithubApiError);
  expect(error).toMatchObject({ status: expected, message: expect.stringMatching(message) });
});

it.each([
  ['a primary limit', 403, { 'X-RateLimit-Remaining': '0' }, '{}', undefined],
  ['a secondary limit', 403, { 'Retry-After': '30' }, '{}', 30],
  ['a limit named in the body', 403, {}, '{"message":"secondary rate limit"}', undefined],
  ['a 429', 429, {}, '{}', undefined],
] as const)('stops asking after %s', async (_name, status, headers, body, retryAfter) => {
  const { api, fetcher } = github(() => new Response(body, { status, headers }));
  await expect(api.list('pulls?state=all', 1)).rejects.toMatchObject({ status: 429, retryAfter });
  // Not a missing answer, which would fall back to dates.
  await expect(api.range('v1', 'v2')).rejects.toMatchObject({ status: 429, retryAfter });
  await expect(api.contains('v2', 'a'.repeat(40))).rejects.toMatchObject({ status: 429 });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('reports a limit met while comparing, and not another failure', async () => {
  const limit = () => new Response('{}', { status: 429, headers: { 'Retry-After': '7' } });
  await expect(github(limit).api.range('v1', 'v2')).rejects.toMatchObject({ retryAfter: 7 });
  await expect(github(limit).api.contains('v2', 'a'.repeat(40))).rejects.toMatchObject({
    status: 429,
    retryAfter: 7,
  });
  const failing = github(() => new Response('{}', { status: 500 }));
  expect(await failing.api.range('v1', 'v2')).toBeNull();
  expect(await failing.api.contains('v2', 'a'.repeat(40))).toBeNull();
});

it('reads what one release added to another', async () => {
  const commits = [{ sha: 'ABC', commit: { message: 'feat: one (THR-1)\n\nTHR-2' } }];
  const { api, fetcher } = github(() => Response.json({ total_commits: 1, commits }));
  expect(await api.range('v1', 'release/v2')).toEqual({
    shas: new Set(['abc']),
    subjects: ['feat: one (THR-1)'],
    complete: true,
  });
  expect(fetcher.mock.calls[0]![0]).toBe(
    'https://api.github.com/repos/acme/app/compare/v1...release%2Fv2',
  );
  const longer = github(() => Response.json({ total_commits: 251, commits }));
  expect(await longer.api.range('v1', 'v2')).toMatchObject({ complete: false });
  const missing = github(() => new Response('{}', { status: 404 }));
  expect(await missing.api.range('v1', 'v2')).toBeNull();
});

it('asks nothing after its deadline', async () => {
  const { fetcher } = github(() => page([]));
  const api = new GithubApi('acme/app', 'secret', AbortSignal.abort());
  await expect(api.list('pulls?state=all', 1)).rejects.toMatchObject({ status: 502 });
  expect(await api.contains('v1', 'a'.repeat(40))).toBeNull();
  expect(fetcher).not.toHaveBeenCalled();
});

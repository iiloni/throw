import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
vi.mock('./auth', () => ({ getAuthToken: () => 'token' }));

const fetcher = vi.fn<typeof fetch>();
const mark = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };
const range = JSON.stringify({ min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION });

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  vi.stubGlobal('fetch', fetcher.mockReset());
});
afterEach(() => vi.unstubAllGlobals());

/** How a change fails that gets this answer, from a server that marks its own or one that does not. */
async function answered(server: 'marks' | 'old', status: number, body: string, marked = false) {
  fetcher
    .mockResolvedValueOnce(new Response(range, { headers: server === 'marks' ? mark : {} }))
    .mockResolvedValueOnce(new Response(body, { status, headers: marked ? mark : {} }));
  const { api, ApiError } = await import('./api');
  const error: unknown = await api.updateComment('1', { body: [] }).catch((reason) => reason);
  if (!(error instanceof ApiError)) throw error;
  expect(error.status).toBe(status);
  return error;
}

const page = '<html><h1>Forbidden</h1></html>';
const otherJson = ['{"message":"Forbidden"}', '{"error":true}', '["error"]', 'null', ''];
const refusals = [
  '{"error":"Comment not found"}',
  // What the validator answers.
  '{"success":false,"error":{"name":"ZodError","message":"[]"}}',
];

describe.each([400, 403, 404, 413])('a change answered %i', (status) => {
  it.each(refusals)('is refused by a server that marks its answers: %s', async (body) => {
    expect((await answered('marks', status, body, true)).refused).toBe(true);
  });

  it.each([page, ...otherJson, ...refusals])('is not refused by a proxy: %s', async (body) => {
    expect((await answered('marks', status, body)).refused).toBe(false);
  });

  it.each(refusals)('is refused by a server from before the mark: %s', async (body) => {
    expect((await answered('old', status, body)).refused).toBe(true);
  });

  it.each([page, ...otherJson])(
    'is not refused by a proxy before such a server: %s',
    async (body) => {
      expect((await answered('old', status, body)).refused).toBe(false);
    },
  );
});

it('is not refused by a server without the route, which an update can add', async () => {
  expect((await answered('marks', 404, '404 Not Found', true)).refused).toBe(false);
});

it('goes by the answer itself when the server was updated since the last check', async () => {
  expect((await answered('old', 404, refusals[0]!, true)).refused).toBe(true);
});

it('learns at the next check that the server is an older one again', async () => {
  vi.useFakeTimers();
  try {
    expect((await answered('marks', 404, refusals[0]!)).refused).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect((await answered('old', 404, refusals[0]!)).refused).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('asks for files and drops notifications while the account is held, but changes nothing', async () => {
  fetcher.mockImplementation(async (url) =>
    String(url).endsWith('/compatibility')
      ? new Response(JSON.stringify({ min: 1, max: API_PROTOCOL_VERSION, reminders: true }), {
          headers: mark,
        })
      : new Response('{"links":[],"expiresAt":"2026-01-01T00:00:00.000Z","ok":true}', {
          headers: mark,
        }),
  );
  const { api } = await import('./api');
  const { ChangeHeldError, holdChangesWhile } = await import('./signOutMark');
  holdChangesWhile(() => true);
  const asked = () =>
    fetcher.mock.calls.map(([url]) => String(url)).filter((url) => !url.endsWith('/compatibility'));
  await expect(api.updateComment('1', { body: [] })).rejects.toBeInstanceOf(ChangeHeldError);
  expect(asked()).toEqual([]);
  await api.attachmentLinks(['1']);
  await api.deletePushSubscription('https://push.example/1');
  expect(asked()).toEqual([
    'https://throw.example/api/attachments/access',
    'https://throw.example/api/push/subscriptions',
  ]);
});

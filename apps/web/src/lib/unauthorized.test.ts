import { API_PROTOCOL_HEADER, API_PROTOCOL_VERSION } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./serverUrl', () => ({ getServerUrl: () => 'https://throw.example' }));
const auth = vi.hoisted(() => ({ token: 'token' }));
vi.mock('./auth', () => ({ getAuthToken: () => auth.token }));

const SHAPE = 'https://throw.example/api/shapes/projects';
const mark = { [API_PROTOCOL_HEADER]: String(API_PROTOCOL_VERSION) };
const range = { min: API_PROTOCOL_VERSION, max: API_PROTOCOL_VERSION };

/** What answers each kind of request. */
let checked: () => Response | Promise<Response>;
let session: () => Response | Promise<Response>;
let data: (url: URL) => Response | Promise<Response>;
const fetcher = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === '/api/compatibility') return checked();
  if (url.pathname === '/api/auth/get-session') return session();
  return data(url);
});
const asked = (path: string) =>
  fetcher.mock.calls.filter(([input]) => String(input).endsWith(path)).length;

/** The same answer for an upload, which does not go through `fetch`. */
class FakeUpload {
  status = 0;
  responseText = '';
  headers = '';
  upload = {};
  onload = () => {};
  open() {}
  setRequestHeader() {}
  getAllResponseHeaders() {
    return this.headers;
  }
  async send() {
    const response = await data(new URL('https://throw.example/api/attachments/1/content'));
    this.status = response.status;
    this.responseText = await response.text();
    this.headers = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\r\n');
    this.onload();
  }
}

const proxys = () => new Response('<html><h1>401</h1></html>', { status: 401 });
const servers = () => Response.json({ error: 'Unauthorized' }, { status: 401, headers: mark });
const oldServers = () => Response.json({ error: 'Unauthorized' }, { status: 401 });
const standing = () => Response.json({ user: { id: 'ann' }, session: {} }, { headers: mark });
const ended = () => Response.json(null, { headers: mark });

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  auth.token = 'token';
  fetcher.mockClear();
  vi.stubGlobal('fetch', fetcher);
  vi.stubGlobal('XMLHttpRequest', FakeUpload);
  checked = () => Response.json(range, { headers: mark });
  session = standing;
  data = proxys;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function app() {
  const { api, ApiError } = await import('./api');
  const { compatibleShapeFetch } = await import('./compatibility');
  const { getSyncStatus } = await import('./syncStatus');
  const headers = { Authorization: 'Bearer token' };
  const requests = {
    'a synced table': () => {
      const stop = new AbortController();
      // One that waits for a sign-in does not settle by itself.
      setTimeout(() => stop.abort(new Error('Waits for a sign-in')), 200);
      return compatibleShapeFetch(SHAPE, { headers, signal: stop.signal });
    },
    'a change': () => api.updateComment('1', { body: [] }),
    'an upload': () =>
      api.uploadAttachment('1', new Blob(['a']), {
        signal: new AbortController().signal,
        onProgress: () => {},
      }),
  };
  const fails = (kind: keyof typeof requests): Promise<unknown> =>
    requests[kind]().then(
      () => expect.unreachable(),
      (error: unknown) => error,
    );
  /** The same requests, for a caller that calls them off. */
  const cancelled = async (kind: keyof typeof requests, signal: AbortSignal): Promise<unknown> => {
    if (kind === 'a synced table') return compatibleShapeFetch(SHAPE, { headers, signal });
    if (kind === 'a change') return api.renameAttachment('1', { name: 'a' }, signal);
    return api.uploadAttachment('1', new Blob(['a']), { signal, onProgress: () => {} });
  };
  return { fails, cancelled, ApiError, getSyncStatus };
}

it('stays offline while a proxy refuses the tables but lets the check through', async () => {
  const { fails, getSyncStatus } = await app();
  await fails('a synced table');
  expect(getSyncStatus().offline).toBe(true);
  // The next try asks the check first, which works.
  await fails('a synced table');
  expect(getSyncStatus().offline).toBe(true);
  data = () => new Response('[]', { headers: { ...mark, 'electric-handle': '1' } });
  const { compatibleShapeFetch } = await import('./compatibility');
  expect((await compatibleShapeFetch(SHAPE)).status).toBe(200);
  expect(getSyncStatus()).toMatchObject({ offline: false, signedOut: false });
});

it('goes by the same for a backup that is uploaded', async () => {
  const { getSyncStatus } = await app();
  const { serverBackups, BackupRequestError } = await import('./serverBackups');
  const upload = () => serverBackups.upload(new Blob(['a']), () => {});
  await expect(upload()).rejects.toBeInstanceOf(TypeError);
  expect(getSyncStatus().signedOut).toBe(false);
  data = servers;
  await expect(upload()).rejects.toBeInstanceOf(BackupRequestError);
  expect(getSyncStatus().signedOut).toBe(true);
});

const kinds = ['a synced table', 'a change', 'an upload'] as const;

it.each(kinds)('takes a proxy’s 401 to %s for a server out of reach', async (kind) => {
  const { fails, getSyncStatus } = await app();
  // As `fetch` fails without a connection, which every caller tries again.
  expect(await fails(kind)).toBeInstanceOf(TypeError);
  expect(getSyncStatus().signedOut).toBe(false);
});

it.each(kinds)('ends the session at once over the server’s own 401 to %s', async (kind) => {
  data = servers;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
  expect(asked('/get-session')).toBe(0);
});

it.each(kinds)('ends the session at once over an older server’s 401 to %s', async (kind) => {
  checked = () => Response.json(range);
  data = oldServers;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
});

it.each(kinds)('finds an ended session behind a proxy’s own 401 page to %s', async (kind) => {
  session = ended;
  const { fails, getSyncStatus } = await app();
  await fails(kind);
  expect(getSyncStatus().signedOut).toBe(true);
});

it.each([
  ['the proxy too', proxys],
  ['a sign-in page', () => new Response('<html></html>')],
  ['nothing', () => Promise.reject(new TypeError('Failed to fetch'))],
  ['a server without its database', () => Response.json(null, { status: 500, headers: mark })],
])('keeps the session when asking about it is answered by %s', async (_name, answer) => {
  session = answer;
  const { fails, getSyncStatus } = await app();
  expect(await fails('a change')).toBeInstanceOf(TypeError);
  expect(getSyncStatus().signedOut).toBe(false);
});

it('asks once for all requests that a proxy refuses together, and each time anew', async () => {
  const { fails } = await app();
  await Promise.all([fails('a change'), fails('a change'), fails('an upload')]);
  expect(asked('/get-session')).toBe(1);
  await fails('a change');
  expect(asked('/get-session')).toBe(2);
});

it('checks whether the server is there before it sends more', async () => {
  const { fails } = await app();
  await fails('a change');
  checked = proxys;
  await fails('a change');
  expect(asked('/api/comments/1')).toBe(1);
});

it('believes a server that was put back to an older version since the last check', async () => {
  const { fails, getSyncStatus } = await app();
  data = oldServers;
  checked = () => Response.json(range, { headers: mark });
  await fails('a change');
  expect(getSyncStatus().signedOut).toBe(false);
  checked = () => Response.json(range);
  await fails('a change');
  expect(getSyncStatus().signedOut).toBe(true);
});

it('leaves the session alone when its token was replaced while the server was asked', async () => {
  session = () => {
    auth.token = 'new';
    return ended();
  };
  const { fails, ApiError, getSyncStatus } = await app();
  const error = await fails('a change');
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ staleToken: true });
  expect(getSyncStatus().signedOut).toBe(false);
});

const rows = () =>
  new Response('[]', {
    headers: { ...mark, 'electric-handle': '1', 'electric-up-to-date': '' },
  });
/** The server's answers while nothing changes: it holds a request with `live`. */
const quiet = (url: URL) =>
  url.searchParams.get('live') === 'true' ? new Promise<Response>(() => {}) : rows();

describe('tables that a proxy refused', () => {
  const PROJECTS = `${SHAPE}?offset=1_0&handle=1&live=true`;
  const TAGS = 'https://throw.example/api/shapes/tags?offset=1_0&handle=1&live=true';

  /** Both have been, by a proxy that lets the check through. */
  async function refused() {
    vi.useFakeTimers();
    const { compatibleShapeFetch } = await import('./compatibility');
    const { getSyncStatus } = await import('./syncStatus');
    const ask = (url: string, signal?: AbortSignal) => compatibleShapeFetch(url, { signal });
    for (const url of [PROJECTS, TAGS]) await expect(ask(url)).rejects.toBeInstanceOf(TypeError);
    expect(getSyncStatus().offline).toBe(true);
    return { ask, isOffline: () => getSyncStatus().offline };
  }
  const onlyProjects = (url: URL) => (url.pathname.endsWith('/projects') ? quiet(url) : proxys());

  it('are asked for so that the server answers at once, and then as before', async () => {
    const { ask, isOffline } = await refused();
    data = quiet;
    let answer: Response | undefined;
    for (const url of [PROJECTS, TAGS]) void ask(url).then((response) => (answer = response));
    await vi.advanceTimersByTimeAsync(100);
    expect(isOffline()).toBe(false);
    // Electric's client refuses an answer to such a request without it.
    expect(answer?.headers.has('electric-cursor')).toBe(true);
    expect(answer?.headers.has('electric-up-to-date')).toBe(true);
    const settled = vi.fn();
    void ask(PROJECTS).then(settled);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(settled).not.toHaveBeenCalled();
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain('live=true');
  });

  it('leave nothing to wait for to “Syncing…” once they are let through', async () => {
    const { ask, isOffline } = await refused();
    const { catchUp, LINGER_MS, SHOW_AFTER_MS } = await import('./catchUp');
    let caughtUp = () => {};
    const log = {
      onCaughtUp: (listener: () => void) => {
        caughtUp = listener;
      },
      shown: async () => {},
    };
    catchUp.watch('projects', log, false);
    const followed = catchUp.follow((input) => ask(String(input)));
    data = proxys;
    await expect(followed(PROJECTS)).rejects.toBeInstanceOf(TypeError);
    data = quiet;
    void ask(TAGS);
    void followed(PROJECTS).then(() => {
      caughtUp();
      void followed(PROJECTS);
    });
    await vi.advanceTimersByTimeAsync(LINGER_MS);
    expect(isOffline()).toBe(false);
    await vi.advanceTimersByTimeAsync(SHOW_AFTER_MS);
    expect(catchUp.isShown()).toBe(false);
  });

  it('keep the app offline until the last of them is let through', async () => {
    const { ask, isOffline } = await refused();
    data = onlyProjects;
    void ask(PROJECTS);
    await vi.advanceTimersByTimeAsync(100);
    expect(isOffline()).toBe(true);
    await expect(ask(TAGS)).rejects.toBeInstanceOf(TypeError);
    expect(isOffline()).toBe(true);
    data = quiet;
    void ask(TAGS);
    await vi.advanceTimersByTimeAsync(100);
    expect(isOffline()).toBe(false);
  });

  it.each([
    ['that Electric is down', 502],
    ['that it has no such table', 404],
  ])('are let through once the server itself says %s', async (_, status) => {
    const { ask, isOffline } = await refused();
    data = () => Response.json({ error: 'No' }, { status, headers: mark });
    for (const url of [PROJECTS, TAGS]) await ask(url).catch(() => {});
    expect(isOffline()).toBe(false);
  });

  it('stay refused when the proxy answers something else', async () => {
    const { ask, isOffline } = await refused();
    data = () => new Response('<html>Sign in</html>');
    for (const url of [PROJECTS, TAGS]) await ask(url).catch(() => {});
    expect(isOffline()).toBe(true);
  });

  it('do not count for good when one is no longer asked for', async () => {
    const { ask, isOffline } = await refused();
    data = onlyProjects;
    void ask(PROJECTS);
    await vi.advanceTimersByTimeAsync(61_000);
    data = rows;
    void ask(PROJECTS);
    await vi.advanceTimersByTimeAsync(100);
    expect(isOffline()).toBe(false);
  });

  it('leave it to a waiting change to say that the server is back, and have it sent', async () => {
    const { ask, isOffline } = await refused();
    const { onServerBack } = await import('./compatibility');
    const { addPendingWrite } = await import('./syncStatus');
    const back = vi.fn();
    onServerBack(back);
    addPendingWrite('queued');
    data = quiet;
    for (const url of [PROJECTS, TAGS]) void ask(url);
    await vi.advanceTimersByTimeAsync(100);
    expect(isOffline()).toBe(true);
    expect(back).toHaveBeenCalled();
  });
});

it.each(kinds)('ends %s at once when it is cancelled while the server is asked', async (kind) => {
  checked = () => Response.json({ ...range, attachmentSync: true }, { headers: mark });
  let answerSession = (_: Response) => {};
  session = () =>
    new Promise((resolve) => {
      answerSession = resolve;
    });
  const { cancelled, getSyncStatus } = await app();
  const stop = new AbortController();
  const settled = vi.fn();
  const request = cancelled(kind, stop.signal).catch(settled);
  await vi.waitFor(() => expect(asked('/get-session')).toBe(1));
  expect(settled).not.toHaveBeenCalled();
  const reason = new Error('Cancelled');
  stop.abort(reason);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(settled).toHaveBeenCalledExactlyOnceWith(reason);
  answerSession(ended());
  await request;
  expect(getSyncStatus()).toMatchObject({ offline: false, signedOut: false });
});

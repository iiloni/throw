import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('workbox-core', () => ({ clientsClaim: () => {} }));
vi.mock('workbox-precaching', () => ({
  cleanupOutdatedCaches: () => {},
  createHandlerBoundToURL: () => {},
  precacheAndRoute: () => {},
}));
const { registerRoute } = vi.hoisted(() => ({ registerRoute: vi.fn() }));
vi.mock('workbox-routing', () => ({ NavigationRoute: class {}, registerRoute }));

afterEach(() => vi.unstubAllGlobals());

/** What the worker does as it is installed, by a browser with or without `addRoutes`. */
async function install(addRoutes?: () => Promise<void>) {
  const listen = vi.spyOn(self, 'addEventListener').mockImplementation(() => {});
  vi.stubGlobal('__WB_MANIFEST', []);
  vi.resetModules();
  await import('./sw');
  const listeners = listen.mock.calls.filter(([type]) => String(type) === 'install');
  listen.mockRestore();
  const waits: Promise<unknown>[] = [];
  for (const [, listener] of listeners)
    (listener as (event: unknown) => void)({
      addRoutes,
      waitUntil: (wait: Promise<unknown>) => waits.push(wait),
    });
  return Promise.all(waits);
}

it('has what the page asks of the server go past the worker', async () => {
  const addRoutes = vi.fn(async () => {});
  await install(addRoutes);
  expect(addRoutes).toHaveBeenCalledExactlyOnceWith([
    { condition: { urlPattern: '/api/*' }, source: 'network' },
    { condition: { urlPattern: '/build.json' }, source: 'network' },
  ]);
});

it('installs in a browser that has no such routes, or refuses them', async () => {
  await expect(install()).resolves.toBeDefined();
  await expect(install(() => Promise.reject(new TypeError('No')))).resolves.toBeDefined();
});

/** What the worker answers to a form sent to the share target. */
async function share(fields: Record<string, string | File> | Error) {
  registerRoute.mockClear();
  await install();
  const route = registerRoute.mock.calls.find(([, , method]) => method === 'POST');
  const [matches, handle] = route as [
    (at: { url: URL }) => boolean,
    (sent: {
      request: { formData: () => Promise<FormData> };
      event: { waitUntil: (work: Promise<unknown>) => void };
    }) => Promise<Response>,
  ];
  const url = (path: string) => ({ url: new URL(path, self.location.origin) });
  expect(matches(url('/share'))).toBe(true);
  expect(matches(url('/share/more'))).toBe(false);
  expect(matches({ url: new URL('https://elsewhere.example/share') })).toBe(false);
  const formData = async () => {
    if (fields instanceof Error) throw fields;
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    return form;
  };
  const work: Promise<unknown>[] = [];
  const event = { waitUntil: (promise: Promise<unknown>) => void work.push(promise) };
  const response = await handle({ request: { formData }, event });
  await Promise.all(work);
  expect(response.status).toBe(303);
  const { pathname, searchParams } = new URL(response.headers.get('location') ?? '');
  expect(pathname).toBe('/share');
  return Object.fromEntries(searchParams);
}

it('keeps a share before it opens a page, and tells that page only which one', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const { id, ...rest } = await share({ title: 'Example', url: 'https://example.com' });
  expect(rest).toEqual({});
  const { getIncomingShare } = await import('./lib/shareInbox');
  expect(await getIncomingShare(id ?? '')).toMatchObject({ title: 'Example', userId: null });
});

it('stores files past the answer, for as long as that takes', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  const { id } = await share({ files: new File(['words'], 'a.txt') });
  const { getIncomingShare } = await import('./lib/shareInbox');
  expect(await getIncomingShare(id ?? '')).toMatchObject({
    files: [{ name: 'a.txt', ready: true }],
  });
});

it('says why it kept nothing', async () => {
  // jsdom has no IndexedDB.
  expect(await share({ text: 'Words' })).toEqual({ error: 'storage' });
  expect(await share({ text: ' ' })).toEqual({ error: 'empty' });
  expect(await share(new Error('Unreadable form'))).toEqual({ error: 'storage' });
});

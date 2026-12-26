import { expect, it, vi } from 'vitest';

vi.mock('workbox-core', () => ({ clientsClaim: () => {} }));
vi.mock('workbox-precaching', () => ({
  cleanupOutdatedCaches: () => {},
  createHandlerBoundToURL: () => {},
  precacheAndRoute: () => {},
}));
vi.mock('workbox-routing', () => ({ NavigationRoute: class {}, registerRoute: () => {} }));

/** What the worker does as it is installed, by a browser with or without `addRoutes`. */
async function install(addRoutes?: () => Promise<void>) {
  const listen = vi.spyOn(self, 'addEventListener').mockImplementation(() => {});
  vi.stubGlobal('__WB_MANIFEST', []);
  vi.resetModules();
  await import('./sw');
  const listeners = listen.mock.calls.filter(([type]) => String(type) === 'install');
  listen.mockRestore();
  vi.unstubAllGlobals();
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

/** An in-memory Cache API for jsdom, which has none: text bodies keyed by URL path. */
export function memoryCaches() {
  const stores = new Map<string, Map<string, string>>();
  const caches = {
    async open(name: string) {
      const store = stores.get(name) ?? new Map<string, string>();
      stores.set(name, store);
      return {
        async put(request: string, response: Response) {
          store.set(request, await response.text());
        },
        async match(request: string) {
          const body = store.get(request);
          return body === undefined ? undefined : new Response(body);
        },
      };
    },
  };
  return { caches: caches as unknown as CacheStorage, stores };
}

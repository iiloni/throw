import { uuidv7 } from 'uuidv7';

/**
 * Sends a shape's request so that the server answers at once, also one that it would otherwise hold
 * until there is a change (`live`). It reads the same log from the same place, and Electric's client
 * takes the answer for one to what it asked.
 */
export async function answeredAtOnce(
  fetchShape: typeof fetch,
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
) {
  const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
  if (url.searchParams.get('live') !== 'true') return fetchShape(input, init);
  url.searchParams.delete('live');
  url.searchParams.delete('live_sse');
  url.searchParams.delete('experimental_live_sse');
  const cursor = uuidv7();
  url.searchParams.set('cache-buster', cursor);
  const request = input instanceof Request ? new Request(url, input) : url;
  const response = await fetchShape(request, { ...init, cache: 'no-store' });
  if (!response.ok) return response;
  // Electric validates this header for live requests. Non-live reads omit it, so supply
  // an opaque cache cursor while keeping the actual shape handle and offset unchanged.
  const headers = new Headers(response.headers);
  headers.set('electric-cursor', cursor);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

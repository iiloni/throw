import type { IncomingMessage, ServerResponse } from 'node:http';

/** What Node allows a request by default. */
const DEFAULT_MS = 5 * 60 * 1000;

type RequestSource = {
  on(
    event: 'request',
    listener: (request: IncomingMessage, response: ServerResponse) => void,
  ): unknown;
};

/**
 * Closes connections whose request has not arrived whole in time, so that a client sending a
 * byte now and then cannot hold them. `except` names the paths that may take as long as the
 * server's own `requestTimeout`.
 */
export function closeSlowRequests(
  server: RequestSource,
  { except, ms = DEFAULT_MS }: { except: (path: string) => boolean; ms?: number },
) {
  server.on('request', (request, response) => {
    if (except(request.url?.split('?')[0] ?? '')) return;
    const timer = setTimeout(() => {
      if (!request.complete) request.destroy();
    }, ms).unref();
    response.once('close', () => clearTimeout(timer));
  });
}

import type { IncomingMessage, ServerResponse } from 'node:http';

/** How long requests under way get for their answer. A large upload or download is cut off then. */
const REQUESTS_MS = 2000;
/** How long a stop may take in all. Docker kills the container after ten seconds. */
const STOP_MS = 8000;

/**
 * Runs `stop` at the first signal to stop, then exits, also when it fails or takes too long, as it
 * does when Postgres no longer answers. Later signals change nothing.
 *
 * To be called before anything is awaited: Node is the container's first process, and Linux
 * ignores a signal which that one has no handler for.
 */
export function onStopSignal(
  stop: () => Promise<unknown>,
  {
    ms = STOP_MS,
    source = process,
    exit = (code: number) => process.exit(code),
  }: {
    ms?: number;
    source?: Pick<NodeJS.EventEmitter, 'on'>;
    exit?: (code: number) => void;
  } = {},
) {
  let stopping = false;
  const onSignal = async () => {
    if (stopping) return;
    stopping = true;
    const timer = setTimeout(() => {
      console.warn('Stopping took too long, so what was still under way is cut off.');
      exit(0);
    }, ms);
    try {
      await stop();
    } catch (error) {
      console.error('Could not stop everything', error);
    }
    clearTimeout(timer);
    exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT']) source.on(signal, onSignal);
}

type StoppableServer = {
  on(
    event: 'request',
    listener: (request: IncomingMessage, response: ServerResponse) => void,
  ): unknown;
  close(): unknown;
  // Only an HTTP/1 server has it, which this one is.
  closeAllConnections?(): void;
};

/**
 * Returns what takes no more connections and waits for the requests under way. `cut` names the
 * paths that are not waited for. `server.close()` alone would wait for those, and for a connection
 * that a browser opened ahead of time and sent nothing on.
 */
export function requestStopper(
  server: StoppableServer,
  { cut, ms = REQUESTS_MS }: { cut: (path: string) => boolean; ms?: number },
) {
  const waiting = new Set<ServerResponse>();
  const toCut = new Set<ServerResponse>();
  let stopping = false;
  let answered = () => {};
  // Or the client or a proxy goes on using the connection, and the last request on it is cut off.
  const closeAfter = (response: ServerResponse) => {
    if (!response.headersSent) response.setHeader('Connection', 'close');
  };
  server.on('request', (request, response) => {
    const isCut = cut(request.url?.split('?')[0] ?? '');
    // A connection that is still open can bring another request.
    if (isCut && stopping) return void response.destroy();
    if (stopping) closeAfter(response);
    const group = isCut ? toCut : waiting;
    group.add(response);
    response.once('close', () => {
      group.delete(response);
      if (waiting.size === 0) answered();
    });
  });
  return async () => {
    stopping = true;
    server.close();
    for (const response of toCut) response.destroy();
    for (const response of waiting) closeAfter(response);
    if (waiting.size > 0)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        answered = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    server.closeAllConnections?.();
  };
}

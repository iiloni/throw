/** How long an upload may make no progress before it counts as a lost connection. */
export const STALL_MS = 120_000;

/** `xhr.getAllResponseHeaders()` as headers. */
export function headersOf(lines: string) {
  const headers = new Headers();
  for (const line of lines.trim().split(/[\r\n]+/)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return headers;
}

/**
 * Sends a file as `fetch` would, and says how much of it has left, which `fetch` cannot. Rejects
 * when there is no answer, and when nothing has moved for `STALL_MS`: the server reads the file
 * once it is there, so that includes the time it takes for it.
 */
export function uploadFetch(
  url: string,
  {
    method,
    headers,
    body,
    signal,
    onProgress,
  }: {
    method: string;
    headers: Record<string, string>;
    body: Blob;
    signal: AbortSignal;
    onProgress: (sent: number) => void;
  },
) {
  return new Promise<Response>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const request = new XMLHttpRequest();
    let stalled: ReturnType<typeof setTimeout> | undefined;
    const abort = () => request.abort();
    const moved = () => {
      clearTimeout(stalled);
      stalled = setTimeout(abort, STALL_MS);
    };
    const finish = () => {
      clearTimeout(stalled);
      signal.removeEventListener('abort', abort);
    };
    request.open(method, url);
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => {
      moved();
      onProgress(event.loaded);
    };
    request.onload = () => {
      finish();
      const empty = request.status === 204 || request.status === 304;
      resolve(
        new Response(empty ? null : request.responseText, {
          status: request.status,
          headers: headersOf(request.getAllResponseHeaders()),
        }),
      );
    };
    const fail = () => {
      finish();
      reject(signal.aborted ? signal.reason : new TypeError('The upload was interrupted'));
    };
    request.onerror = fail;
    request.onabort = fail;
    signal.addEventListener('abort', abort, { once: true });
    moved();
    request.send(body);
  });
}

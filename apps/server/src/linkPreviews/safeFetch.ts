import type { LookupAddress } from 'node:dns';
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { BlockList } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { env } from '../env';
import { resolveAllowed, type WebhookPolicy } from '../webhooks/policy';
import { pinnedLookup, systemResolve } from '../webhooks/send';

/**
 * Fetching pages for link previews (ADR 0020). Anyone who can write a task can make the
 * server request a URL, so every request and every redirect goes through the webhooks' address
 * policy (ADR 0015) with no trusted hosts: each name must resolve only to public addresses,
 * and the connection is handed exactly the addresses that were checked, so a rebinding name
 * cannot swap in a private one. Bodies, time and redirects are capped; credentials in URLs are
 * refused.
 */

export class FetchError extends Error {}

/** Public addresses only; loopback too when a test server needs it. */
export const linkPreviewPolicy = (
  allowLoopback = env.LINK_PREVIEW_ALLOW_LOOPBACK,
): WebhookPolicy => ({
  allowedHosts: [],
  allowedCidrs: new BlockList(),
  allowLoopbackHttp: allowLoopback,
});

export type FetchedResponse = {
  /** The URL after redirects. */
  url: string;
  contentType: string;
  body: Buffer;
};

type Resolve = (hostname: string, signal?: AbortSignal) => Promise<LookupAddress[]>;

export type SafeFetchOptions = {
  /** Largest body to read, after decompression. Longer bodies are cut off or refused. */
  maxBytes: number;
  /** MIME type prefixes to accept, such as `text/html` or `image/`. `''` accepts any. */
  accept: readonly string[];
  /** Time for the whole request, redirects included. */
  timeoutMs?: number;
  /** Stop at `maxBytes` instead of failing: a page's head is enough for a preview. */
  truncate?: boolean;
  policy?: WebhookPolicy;
  resolve?: Resolve;
};

export const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 10_000;
const USER_AGENT =
  'Mozilla/5.0 (compatible; ThrowLinkPreview/1.0; +https://github.com/iiloni/throw)';

function checkUrl(url: URL) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError(`Unsupported protocol ${url.protocol}`);
  }
  if (url.username || url.password) throw new FetchError('URLs with credentials are not fetched');
  return url.hostname.replace(/^\[|\]$/g, '');
}

function request(
  url: URL,
  addresses: LookupAddress[],
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.get(
      url,
      {
        signal,
        agent: false,
        lookup: pinnedLookup(addresses),
        headers: {
          'user-agent': USER_AGENT,
          accept: 'text/html,application/xhtml+xml,image/avif,image/webp,image/*;q=0.9,*/*;q=0.8',
          'accept-encoding': 'gzip, deflate, br',
          'accept-language': 'en;q=0.9, *;q=0.5',
        },
      },
      resolve,
    );
    req.on('error', reject);
  });
}

function decoder(coding: string) {
  switch (coding) {
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    case 'br':
      return createBrotliDecompress();
    default:
      return null;
  }
}

/** The body as sent, undoing each content coding (`gzip, br`) last applied first. */
function decoded(response: IncomingMessage) {
  const codings = (response.headers['content-encoding'] ?? '')
    .split(',')
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding && coding !== 'identity');
  let stream: NodeJS.ReadableStream = response;
  for (const coding of codings.reverse()) {
    const next = decoder(coding);
    if (!next) throw new FetchError(`Unsupported content encoding ${coding}`);
    stream = stream.pipe(next);
  }
  return stream;
}

async function readBody(response: IncomingMessage, maxBytes: number, truncate: boolean) {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of decoded(response)) {
      const buffer = chunk as Buffer;
      chunks.push(buffer);
      size += buffer.length;
      if (size > maxBytes && !truncate) throw new FetchError('Response too large');
      if (size >= maxBytes && truncate) break;
    }
  } finally {
    response.destroy();
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
}

/** Rejects once the signal aborts, whatever `work` is waiting on (a stalled resolver). */
function racing<T>(work: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(new FetchError('Timed out'));
    const abort = () => reject(new FetchError('Timed out'));
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

/** GETs a public URL, following redirects, within the given limits. */
export async function safeFetch(
  input: string,
  options: SafeFetchOptions,
): Promise<FetchedResponse> {
  const policy = options.policy ?? linkPreviewPolicy();
  const resolve = options.resolve ?? systemResolve;
  const signal = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new FetchError('Not a URL');
  }
  for (let redirects = 0; ; redirects += 1) {
    const hostname = checkUrl(url);
    let addresses: LookupAddress[];
    try {
      addresses = await racing(
        resolveAllowed(hostname, false, policy, (name) => resolve(name, signal)),
        signal,
      );
    } catch (error) {
      if (error instanceof FetchError) throw error;
      throw new FetchError(error instanceof Error ? error.message : 'The name did not resolve');
    }
    const response = await request(url, addresses, signal);
    const status = response.statusCode ?? 0;
    const location = response.headers.location;
    // A refused answer is never read: destroying it stops its body at once.
    if (status >= 300 && status < 400 && location) {
      response.destroy();
      if (redirects >= MAX_REDIRECTS) throw new FetchError('Too many redirects');
      url = new URL(location, url);
      continue;
    }
    if (status < 200 || status >= 300) {
      response.destroy();
      throw new FetchError(`HTTP ${status}`);
    }
    const contentType = (response.headers['content-type'] ?? '').toLowerCase();
    const mime = contentType.split(';')[0]?.trim() ?? '';
    if (!options.accept.some((prefix) => mime.startsWith(prefix))) {
      response.destroy();
      throw new FetchError(`Unexpected content type ${mime || 'none'}`);
    }
    const length = Number(response.headers['content-length']);
    if (!options.truncate && length > options.maxBytes) {
      response.destroy();
      throw new FetchError('Response too large');
    }
    const body = await readBody(response, options.maxBytes, options.truncate ?? false);
    return { url: url.href, contentType, body };
  }
}

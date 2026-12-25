import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { WEBHOOK_HEADERS, WEBHOOK_USER_AGENT, type WebhookEvent } from '@throw/shared';
import { checkWebhookUrl, resolveAllowed, type WebhookPolicy } from './policy';
import { signWebhookBody } from './signing';

/** Attempts before a delivery is given up. A receiver catches up through `list_changes`. */
export const MAX_DELIVERY_ATTEMPTS = 5;
const RETRY_DELAYS_MS = [10_000, 30_000, 120_000, 300_000];

/** The wait after failed attempt number `attempts`, or null when that was the last. */
export function retryDelayMs(attempts: number) {
  if (attempts >= MAX_DELIVERY_ATTEMPTS) return null;
  return RETRY_DELAYS_MS[Math.max(0, attempts - 1)] ?? RETRY_DELAYS_MS.at(-1)!;
}

export const DELIVERY_TIMEOUT_MS = 10_000;
const MAX_ERROR_LENGTH = 200;
const MAX_RESPONSE_BYTES = 64 * 1024;

export type SendResult = { ok: boolean; responseStatus: number | null; error: string | null };

type Resolve = (hostname: string) => Promise<LookupAddress[]>;

/**
 * The system resolver runs on libuv's small thread pool, which the rest of the server shares.
 * A receiver whose name servers stall would hold those threads, so few lookups run at once.
 */
const MAX_CONCURRENT_LOOKUPS = 2;
let activeLookups = 0;
const waitingLookups: (() => void)[] = [];

/**
 * A caller that gives up (`signal`) while waiting for a turn leaves the queue. A lookup already
 * running cannot be stopped, and holds its turn until the system resolver answers.
 */
export async function systemResolve(
  hostname: string,
  signal?: AbortSignal,
): Promise<LookupAddress[]> {
  if (activeLookups >= MAX_CONCURRENT_LOOKUPS)
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        signal?.removeEventListener('abort', abandon);
        resolve();
      };
      const abandon = () => {
        const index = waitingLookups.indexOf(turn);
        if (index !== -1) waitingLookups.splice(index, 1);
        reject(new Error('Gave up waiting to resolve the name'));
      };
      if (signal?.aborted) return abandon();
      signal?.addEventListener('abort', abandon, { once: true });
      waitingLookups.push(turn);
    });
  activeLookups += 1;
  try {
    return await new Promise((resolve, reject) =>
      dnsLookup(hostname, { all: true, verbatim: true }, (error, addresses) =>
        error ? reject(error) : resolve(addresses),
      ),
    );
  } finally {
    activeLookups -= 1;
    waitingLookups.shift()?.();
  }
}

const timedOut = () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });

/** Rejects when the delivery's time runs out, whatever step it is in. */
function withDeadline<T>(work: Promise<T>, deadline: number) {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timedOut()), Math.max(0, deadline - Date.now()));
    }),
  ]).finally(() => clearTimeout(timer));
}

export const boundedError = (message: string) =>
  message.length > MAX_ERROR_LENGTH ? `${message.slice(0, MAX_ERROR_LENGTH - 1)}…` : message;

/**
 * Hands the connection only addresses that passed the policy, so the address checked is
 * the address connected to.
 */
export function pinnedLookup(addresses: LookupAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const wanted = options.family === 4 || options.family === 6 ? options.family : 0;
    const usable = addresses.filter((entry) => !wanted || entry.family === wanted);
    if (usable.length === 0) {
      const error = Object.assign(new Error('No allowed address'), { code: 'ENOTFOUND' });
      callback(error, '', 4);
      return;
    }
    if (options.all) callback(null, usable);
    else callback(null, usable[0]!.address, usable[0]!.family);
  };
}

function describe(error: unknown) {
  if (!(error instanceof Error)) return 'The delivery failed';
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EWEBHOOKADDRESS') return error.message;
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'The receiver’s name did not resolve';
  if (code === 'ECONNREFUSED') return 'The receiver refused the connection';
  if (code === 'ETIMEDOUT' || error.name === 'TimeoutError')
    return 'The receiver did not answer in time';
  if (code?.startsWith('ERR_TLS') || code?.includes('CERT')) return `TLS failed: ${code}`;
  return boundedError(error.message || 'The delivery failed');
}

const PLAIN_ERRORS = new Set([
  'The delivery failed',
  'The receiver’s name did not resolve',
  'The receiver’s address is private',
  'The receiver’s name resolves to a private address',
  'The receiver refused the connection',
  'The receiver did not answer in time',
  'This server does not send webhooks to private addresses',
  'This server does not send webhooks to local network names',
  'The signing secret cannot be read. Make a new secret.',
]);
const PLAIN_ERROR_PATTERNS = [
  /^The receiver answered HTTP \d+$/,
  /^The receiver redirected \(HTTP \d+\); redirects are not followed$/,
  /^TLS failed: [A-Z0-9_]+$/,
];

/**
 * A stored delivery error for an agent (THR-332), which must never read the webhook's address.
 * Throw's own words pass; anything else came from Node, and may quote the address.
 */
export const publicDeliveryError = (error: string | null) =>
  error === null ||
  PLAIN_ERRORS.has(error) ||
  PLAIN_ERROR_PATTERNS.some((pattern) => pattern.test(error))
    ? error
    : 'The delivery failed. Settings has the details.';

/**
 * POSTs one signed delivery. Redirects are not followed: a receiver that answers 3xx fails,
 * since following it would reach an address the policy never checked.
 */
export async function sendWebhook(
  {
    url,
    secret,
    event,
    deliveryId,
    body,
  }: { url: string; secret: string; event: WebhookEvent; deliveryId: string; body: string },
  policy: WebhookPolicy,
  { resolve = systemResolve, timeoutMs = DELIVERY_TIMEOUT_MS } = {},
): Promise<SendResult> {
  const checked = checkWebhookUrl(url, policy);
  if (!checked.ok) return { ok: false, responseStatus: null, error: checked.reason };
  const { url: target, hostname, hostTrusted } = checked.checked;
  // One budget covers resolving the name, connecting and the answer.
  const deadline = Date.now() + timeoutMs;
  try {
    const addresses = await withDeadline(
      resolveAllowed(hostname, hostTrusted, policy, resolve),
      deadline,
    );
    const remaining = Math.max(1, deadline - Date.now());
    const status = await new Promise<number>((resolve, reject) => {
      const request = (target.protocol === 'https:' ? httpsRequest : httpRequest)(
        target,
        {
          method: 'POST',
          lookup: pinnedLookup(addresses),
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            'User-Agent': WEBHOOK_USER_AGENT,
            [WEBHOOK_HEADERS.event]: event,
            [WEBHOOK_HEADERS.delivery]: deliveryId,
            [WEBHOOK_HEADERS.signature]: signWebhookBody(secret, body),
          },
          // No pooled sockets: each delivery resolves and checks its own address.
          agent: false,
          timeout: remaining,
        },
        (response) => {
          let received = 0;
          response.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) response.destroy();
          });
          response.on('end', () => resolve(response.statusCode ?? 0));
          response.on('close', () => resolve(response.statusCode ?? 0));
          response.on('error', () => resolve(response.statusCode ?? 0));
        },
      );
      const timer = setTimeout(() => request.destroy(timedOut()), remaining);
      request.on('timeout', () => request.destroy(timedOut()));
      request.on('error', reject);
      request.on('close', () => clearTimeout(timer));
      request.end(body);
    });
    if (status >= 200 && status < 300) return { ok: true, responseStatus: status, error: null };
    if (status >= 300 && status < 400)
      return {
        ok: false,
        responseStatus: status,
        error: `The receiver redirected (HTTP ${status}); redirects are not followed`,
      };
    return { ok: false, responseStatus: status, error: `The receiver answered HTTP ${status}` };
  } catch (error) {
    return { ok: false, responseStatus: null, error: describe(error) };
  }
}

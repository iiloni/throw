import { oauthApprovalSchema } from '@throw/shared';

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The address a decision returns to, if a browser may be sent there. The server only registers
 * HTTPS and loopback callbacks; this page never follows anything else, such as a script URL.
 */
export function safeCallback(callbackUrl: string): string | null {
  if (!URL.canParse(callbackUrl)) return null;
  const { protocol, hostname, href } = new URL(callbackUrl);
  if (protocol === 'https:') return href;
  return protocol === 'http:' && LOOPBACK.includes(hostname) ? href : null;
}

/** Whether the app waits on this device, as a command line client does. */
export function isLoopbackHost(host: string) {
  return LOOPBACK.includes(host.replace(/:\d+$/, ''));
}

/** A name for the connection: the client's own, as far as a connection's name may run. */
export function suggestedName(clientName: string) {
  const name = oauthApprovalSchema.shape.name.safeParse([...clientName].slice(0, 80).join(''));
  return name.success ? name.data : [...clientName].slice(0, 40).join('').trim();
}

import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { env } from '../env';

export const ATTACHMENT_ACCESS_MS = 60 * 60 * 1000;

/** The agent a link was given to, and the token it used: ids, which open nothing by themselves. */
const agentSchema = z.object({ tokenId: z.uuid(), agentId: z.uuid() });
export type AccessAgent = z.infer<typeof agentSchema>;
const accessSchema = z.object({
  userId: z.string(),
  id: z.uuid(),
  expires: z.number().int(),
  agent: agentSchema.optional(),
});
const sign = (payload: string) =>
  createHmac('sha256', env.BETTER_AUTH_SECRET).update(`attachment:${payload}`).digest('base64url');

/**
 * A ticket to read one attachment for an hour, for `<img>` and `<video>`, which cannot send a
 * session, and for an agent's download. It names whose access it stands for, and every request
 * checks that this user can still read the file, so leaving the workspace ends it at once. One
 * given to an agent names it too, and ends when the agent is paused or loses the project.
 */
export function issueAttachmentAccess(
  userId: string,
  id: string,
  now = Date.now(),
  agent?: AccessAgent,
) {
  const payload = Buffer.from(
    JSON.stringify({ userId, id, expires: now + ATTACHMENT_ACCESS_MS, agent }),
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/** The path of a file's link, relative to the server's address. */
export const attachmentLink = (userId: string, id: string, now?: number, agent?: AccessAgent) =>
  `/api/attachments/${id}/content?access=${issueAttachmentAccess(userId, id, now, agent)}`;

/** Whom a ticket for this attachment stands for, or null if it is not one or has expired. */
export function readAttachmentAccess(ticket: string, id: string, now = Date.now()) {
  try {
    const [payload, signature, extra] = ticket.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const expected = Buffer.from(sign(payload));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    const parsed = accessSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    return parsed.success && parsed.data.id === id && parsed.data.expires > now
      ? { userId: parsed.data.userId, agent: parsed.data.agent ?? null }
      : null;
  } catch {
    return null;
  }
}

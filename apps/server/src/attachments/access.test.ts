import { expect, it } from 'vitest';
import { ATTACHMENT_ACCESS_MS, issueAttachmentAccess, readAttachmentAccess } from './access';

const id = '0199a0a0-0000-7000-8000-00000000000a';
const other = '0199a0a0-0000-7000-8000-00000000000b';
const now = 1_800_000_000_000;

it('opens one attachment for its user, until it expires', () => {
  const ticket = issueAttachmentAccess('ada', id, now);
  const ada = { userId: 'ada', agent: null };
  expect(readAttachmentAccess(ticket, id, now)).toEqual(ada);
  expect(readAttachmentAccess(ticket, id, now + ATTACHMENT_ACCESS_MS - 1)).toEqual(ada);
  expect(readAttachmentAccess(ticket, id, now + ATTACHMENT_ACCESS_MS)).toBeNull();
  expect(readAttachmentAccess(ticket, other, now)).toBeNull();
});

it('names the agent it was given to', () => {
  const agent = { tokenId: other, agentId: id };
  expect(readAttachmentAccess(issueAttachmentAccess('ada', id, now, agent), id, now)).toEqual({
    userId: 'ada',
    agent,
  });
});

it('refuses a changed or made-up ticket', () => {
  const [payload, signature] = issueAttachmentAccess('ada', id, now).split('.');
  const forged = Buffer.from(
    JSON.stringify({ userId: 'eve', id, expires: now + ATTACHMENT_ACCESS_MS }),
  ).toString('base64url');
  for (const ticket of [
    '',
    '.',
    'nonsense',
    payload!,
    `${payload}.`,
    `${payload}.${signature}.x`,
    `${payload}.${signature!.slice(0, -1)}`,
    `${forged}.${signature}`,
  ])
    expect(readAttachmentAccess(ticket, id, now), ticket).toBeNull();
});

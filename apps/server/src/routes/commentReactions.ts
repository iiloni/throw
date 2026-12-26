import { zValidator } from '@hono/zod-validator';
import { createCommentReactionSchema, type TxidResponse } from '@throw/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { addCommentReaction, removeCommentReaction } from '../lib/commentReactionWrites';
import { requireUser } from '../lib/requireUser';

const idParam = zValidator('param', z.object({ id: z.uuid() }));

/**
 * Emoji reactions on comments. Both writes are safe to replay: a reaction is added once per
 * reactor and emoji, and removing one that is gone changes nothing.
 */
export const commentReactionRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .post('/', zValidator('json', createCommentReactionSchema), async (c) => {
    const userId = c.get('user')!.id;
    const result = await addCommentReaction({ userId }, c.req.valid('json'));
    // Also a comment deleted while the reaction waited in an outbox: it is dropped.
    if (result === 'not-found') return c.json({ error: 'Comment not found' }, 404);
    if (result === 'taken') return c.json({ error: 'Reaction id is in use' }, 409);
    const { reaction: _, ...answer } = result;
    return c.json(answer satisfies TxidResponse, answer.txid === null ? 200 : 201);
  })
  .delete('/:id', idParam, async (c) => {
    const userId = c.get('user')!.id;
    const { id } = c.req.valid('param');
    const result = await removeCommentReaction({ userId }, id);
    if (result === 'not-reactor')
      return c.json({ error: 'Only the one who reacted can remove it' }, 403);
    return c.json({ txid: result });
  });

import { ECDH } from 'node:crypto';
import { zValidator } from '@hono/zod-validator';
import {
  type PushKey,
  pushSubscriptionSchema,
  removePushSubscriptionSchema,
  type TestPushResponse,
} from '@throw/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../context';
import { requireUser } from '../lib/requireUser';
import { notifyUser, removeSubscription, saveSubscription, vapidKeys } from '../push';
import { isPushEndpoint } from '../push/webPush';

/** The browsers each user gets notifications on (ADR 0021). */
export const pushRoutes = new Hono<AppEnv>()
  .use(requireUser)
  .get('/key', async (c) => {
    // A restore can change the key; a cached one would keep a browser on a subscription the
    // push service then refuses.
    c.header('Cache-Control', 'no-store');
    return c.json({ publicKey: (await vapidKeys()).publicKey } satisfies PushKey);
  })
  .post('/subscriptions', zValidator('json', pushSubscriptionSchema), async (c) => {
    const subscription = c.req.valid('json');
    if (!isPushEndpoint(subscription.endpoint)) {
      return c.json({ error: 'This browser uses a push service Throw does not know.' }, 400);
    }
    try {
      // The shared schema validates the wire format. OpenSSL also checks curve membership.
      const point = Buffer.from(subscription.keys.p256dh, 'base64url');
      if (ECDH.convertKey(point, 'prime256v1', undefined, 'base64url') !== subscription.keys.p256dh)
        return c.json({ error: 'Invalid subscription public key.' }, 400);
    } catch {
      return c.json({ error: 'Invalid subscription public key.' }, 400);
    }
    await saveSubscription(c.get('user')!.id, subscription);
    return c.json({ ok: true });
  })
  .delete('/subscriptions', zValidator('json', removePushSubscriptionSchema), async (c) => {
    await removeSubscription(c.get('user')!.id, c.req.valid('json').endpoint);
    return c.json({ ok: true });
  })
  .post('/test', zValidator('json', removePushSubscriptionSchema), async (c) => {
    const sent = await notifyUser(
      c.get('user')!.id,
      {
        type: 'test',
        taskId: null,
        title: 'Throw notifications are on',
        body: 'Reminders will show up here.',
      },
      c.req.valid('json').endpoint,
    );
    return c.json({ sent } satisfies TestPushResponse);
  });

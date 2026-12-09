import { zValidator } from '@hono/zod-validator';
import {
  linkAssetHashSchema,
  normalizeUrl,
  refreshLinkPreviewSchema,
  requestLinkPreviewsSchema,
} from '@throw/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../context';
import { db } from '../db/client';
import { linkPreviewAssets, linkPreviews } from '../db/schema';
import { env } from '../env';
import { requireUser } from '../lib/requireUser';
import { currentTxid } from '../lib/txid';
import { isMember, memberWorkspaces } from '../lib/workspaces';
import { LINK_PREVIEW_CHANNEL, trackUrls } from '../linkPreviews';

/**
 * Thumbnails and icons are public web content named by the SHA-256 of their bytes, so `<img>`
 * tags load them without credentials or a protocol header (the Android app authenticates with
 * a header an image request cannot send). Mounted ahead of the protocol and session checks.
 */
export const linkPreviewAssetRoutes = new Hono<AppEnv>().get(
  '/:hash',
  zValidator('param', z.object({ hash: linkAssetHashSchema })),
  async (c) => {
    const { hash } = c.req.valid('param');
    const [asset] = await db
      .select({ contentType: linkPreviewAssets.contentType, data: linkPreviewAssets.data })
      .from(linkPreviewAssets)
      .where(eq(linkPreviewAssets.hash, hash));
    if (!asset) return c.json({ error: 'Not found' }, 404);
    return c.body(new Uint8Array(asset.data), 200, {
      'content-type': asset.contentType,
      'cache-control': 'public, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
      // The Android app loads them from another origin.
      'cross-origin-resource-policy': 'cross-origin',
    });
  },
);

export const linkPreviewRoutes = new Hono<AppEnv>()
  .use(requireUser)
  // Previews the links of a description still being typed, which is saved only on close, so its
  // cards fill in while it is open. A hint: the save queues the same links anyway.
  .post('/', zValidator('json', requestLinkPreviewsSchema), async (c) => {
    if (!env.LINK_PREVIEWS) return c.json({ error: 'Link previews are turned off' }, 503);
    const userId = c.get('user')!.id;
    const { workspaceId, urls } = c.req.valid('json');
    const normalized = urls.map(normalizeUrl).filter((url) => url !== null);
    if (!(await isMember(db, userId, workspaceId)))
      return c.json({ error: 'Workspace not found' }, 404);
    const queued = await db.transaction((tx) => trackUrls(tx, workspaceId, normalized));
    return c.json({ queued });
  })
  // Fetches a workspace's preview of a link again, as when the page changed or failed to load.
  .post('/refresh', zValidator('json', refreshLinkPreviewSchema), async (c) => {
    if (!env.LINK_PREVIEWS) return c.json({ error: 'Link previews are turned off' }, 503);
    const userId = c.get('user')!.id;
    const { workspaceId, url: input } = c.req.valid('json');
    const url = normalizeUrl(input);
    if (!url) return c.json({ error: 'Not a web link' }, 400);
    const txid = await db.transaction(async (tx) => {
      const updated = await tx
        .update(linkPreviews)
        .set({ status: 'pending' })
        .where(
          and(
            eq(linkPreviews.workspaceId, workspaceId),
            eq(linkPreviews.url, url),
            inArray(linkPreviews.workspaceId, memberWorkspaces(tx, userId, workspaceId)),
          ),
        )
        .returning({ url: linkPreviews.url });
      if (updated.length === 0) return null;
      await tx.execute(sql`SELECT pg_notify(${LINK_PREVIEW_CHANNEL}, '')`);
      return currentTxid(tx);
    });
    if (txid === null) return c.json({ error: 'Preview not found' }, 404);
    return c.json({ txid });
  });

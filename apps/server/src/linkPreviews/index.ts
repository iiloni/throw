import { extractLinks, MAX_TASK_LINKS } from '@throw/shared';
import { and, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { sql as client, db, type Transaction } from '../db/client';
import { linkPreviews } from '../db/schema';
import { env } from '../env';
import { colorHue, parseCssColor } from './colors';
import { fetchIcon, fetchThumbnail } from './images';
import { decodeHtml, MAX_HEAD, parseHtml } from './parseHtml';
import { type SafeFetchOptions, safeFetch } from './safeFetch';

/** Committing a pending preview wakes the worker. */
export const LINK_PREVIEW_CHANNEL = 'throw_link_previews';

export type FoundPreview = Pick<
  typeof linkPreviews.$inferInsert,
  | 'title'
  | 'description'
  | 'siteName'
  | 'imageHash'
  | 'imageWidth'
  | 'imageHeight'
  | 'iconHash'
  | 'hue'
>;

type FetchOptions = Pick<SafeFetchOptions, 'policy' | 'resolve'>;

/** Runs a step that may fail without failing the preview: a missing icon still leaves a title. */
async function optional<T>(step: () => Promise<T>): Promise<T | null> {
  try {
    return await step();
  } catch {
    return null;
  }
}

function fileName(url: string) {
  const path = new URL(url).pathname;
  try {
    return decodeURIComponent(path.split('/').filter(Boolean).at(-1) ?? '') || null;
  } catch {
    return null;
  }
}

const EMPTY: FoundPreview = {
  title: null,
  description: null,
  siteName: null,
  imageHash: null,
  imageWidth: null,
  imageHeight: null,
  iconHash: null,
  hue: null,
};

/** Fetches a link and gathers its preview. Throws when the page cannot be read at all. */
export async function fetchPreview(url: string, options: FetchOptions = {}): Promise<FoundPreview> {
  const page = await safeFetch(url, {
    ...options,
    maxBytes: MAX_HEAD,
    accept: [''],
    truncate: true,
  });
  const mime = page.contentType.split(';')[0]?.trim() ?? '';

  // A link straight to an image previews as that image.
  if (mime.startsWith('image/')) {
    const image = await optional(() => fetchThumbnail(page.url, options));
    return {
      ...EMPTY,
      title: fileName(page.url),
      imageHash: image?.hash ?? null,
      imageWidth: image?.width ?? null,
      imageHeight: image?.height ?? null,
    };
  }
  if (!mime.includes('html')) return { ...EMPTY, title: fileName(page.url) };

  const meta = parseHtml(decodeHtml(page.contentType, page.body), page.url);
  const [image, icon] = await Promise.all([
    meta.image ? optional(() => fetchThumbnail(meta.image as string, options)) : null,
    (async () => {
      for (const candidate of meta.icons) {
        const found = await optional(() => fetchIcon(candidate, options));
        if (found) return found;
      }
      return null;
    })(),
  ]);
  // The site's declared color wins; otherwise the color of its icon. Grays give none.
  const themeRgb = meta.themeColor ? parseCssColor(meta.themeColor) : null;
  const hue = (themeRgb && colorHue(themeRgb)) ?? icon?.hue ?? null;

  return {
    title: meta.title,
    description: meta.description,
    siteName: meta.siteName,
    imageHash: image?.hash ?? null,
    imageWidth: image?.width ?? null,
    imageHeight: image?.height ?? null,
    iconHash: icon?.hash ?? null,
    hue,
  };
}

/** A failed preview is tried again when a write links to it again, at most this often. */
const RETRY_FAILED_AFTER = sql`now() - interval '1 day'`;

/**
 * Adds a pending preview for each new web link in task descriptions or comment bodies of one
 * workspace, inside the write's own transaction, so the rows sync with it and commit wakes the
 * worker. Failed previews linked again are retried, at most daily. Does nothing while
 * `LINK_PREVIEWS` is off. Writes call it last, after queuing their webhooks, so every write
 * takes its locks in the same order and two linking the same page cannot deadlock.
 */
export function trackLinks(
  tx: Transaction,
  workspaceId: string,
  documents: readonly (readonly unknown[] | null | undefined)[],
): Promise<string[]> {
  return trackUrls(
    tx,
    workspaceId,
    documents.flatMap((document) =>
      extractLinks(document)
        .slice(0, MAX_TASK_LINKS)
        .map((link) => link.url),
    ),
  );
}

/** `trackLinks` for normalized URLs, as a description still being typed names them. */
export async function trackUrls(
  tx: Transaction,
  workspaceId: string,
  links: readonly string[],
): Promise<string[]> {
  if (!env.LINK_PREVIEWS) return [];
  // In one order, so concurrent writes linking the same pages wait rather than deadlock.
  const urls = [...new Set(links)].sort();
  if (urls.length === 0) return [];
  const added = await tx
    .insert(linkPreviews)
    .values(urls.map((url) => ({ workspaceId, url })))
    .onConflictDoNothing()
    .returning({ url: linkPreviews.url });
  const retried = await tx
    .update(linkPreviews)
    .set({ status: 'pending' })
    .where(
      and(
        eq(linkPreviews.workspaceId, workspaceId),
        inArray(linkPreviews.url, urls),
        eq(linkPreviews.status, 'failed'),
        or(lt(linkPreviews.fetchedAt, RETRY_FAILED_AFTER), isNull(linkPreviews.fetchedAt)),
      ),
    )
    .returning({ url: linkPreviews.url });
  const queued = [...added, ...retried].map((row) => row.url);
  if (queued.length) await tx.execute(sql`SELECT pg_notify(${LINK_PREVIEW_CHANNEL}, '')`);
  return queued;
}

/**
 * Fetches one URL and fills every workspace's pending row for it. A failure is saved as
 * `failed`, which a card's Refresh or a later write retries.
 */
export async function fetchAndSave(url: string, options: FetchOptions = {}) {
  let values: Partial<typeof linkPreviews.$inferInsert>;
  try {
    values = { ...(await fetchPreview(url, options)), status: 'ready' };
  } catch {
    values = { status: 'failed' };
  }
  // In a transaction so that `db/walNudge.ts` checks that it reaches Electric.
  await db.transaction((tx) =>
    tx
      .update(linkPreviews)
      .set({ ...values, fetchedAt: sql`now()` })
      .where(and(eq(linkPreviews.url, url), eq(linkPreviews.status, 'pending'))),
  );
}

const CONCURRENCY = 4;
const BATCH = 50;
const IDLE_POLL_MS = 60_000;

/**
 * Fetches pending previews in the background: those left by a restart at startup, then each
 * commit that adds one wakes it through LISTEN, with an idle poll for a missed notification. A
 * URL linked from several workspaces is fetched once. Pauses while a backup or restore runs,
 * and never starts while `LINK_PREVIEWS` is off.
 */
export function startLinkPreviewWorker({
  paused,
  fetchOptions = {},
}: {
  paused: () => boolean;
  fetchOptions?: FetchOptions;
}) {
  const inFlight = new Set<string>();
  let timer: NodeJS.Timeout | undefined;
  let stopped = !env.LINK_PREVIEWS;
  let scanning = false;
  let scanRequested = false;
  let unlisten: (() => Promise<void>) | undefined;
  const idle = new Set<() => void>();

  const schedule = (ms: number) => {
    if (stopped) return;
    clearTimeout(timer);
    timer = setTimeout(() => void scan(), ms);
    timer.unref();
  };

  function isIdle() {
    return !inFlight.size && !scanning && !scanRequested;
  }

  function settleIdle() {
    if (!isIdle()) return;
    for (const resolve of idle) resolve();
    idle.clear();
  }

  function start(url: string) {
    inFlight.add(url);
    void fetchAndSave(url, fetchOptions)
      .catch((error: unknown) => console.error('Link preview failed to save', error))
      .finally(() => {
        inFlight.delete(url);
        // A finished fetch frees a slot for what is still waiting.
        wake();
        settleIdle();
      });
  }

  async function scan() {
    if (stopped || scanning) return;
    scanRequested = false;
    scanning = true;
    let wait = IDLE_POLL_MS;
    try {
      if (paused()) {
        wait = 5_000;
        return;
      }
      const room = CONCURRENCY - inFlight.size;
      if (room <= 0) return;
      // A server job across every workspace, so unlike request handlers it does not filter by
      // membership: it only fills rows a member's write added.
      const rows = await db
        .selectDistinct({ url: linkPreviews.url })
        .from(linkPreviews)
        .where(eq(linkPreviews.status, 'pending'))
        .limit(BATCH);
      for (const { url } of rows) {
        if (inFlight.size >= CONCURRENCY) break;
        if (!inFlight.has(url)) start(url);
      }
    } catch (error) {
      console.error('Link preview worker failed', error);
    } finally {
      scanning = false;
      schedule(scanRequested ? 0 : wait);
      settleIdle();
    }
  }

  function wake() {
    if (stopped || scanRequested) return;
    // The current query may miss this commit. Keep the request until the next scan starts.
    scanRequested = true;
    if (!scanning) schedule(0);
  }

  if (!stopped) {
    client
      .listen(LINK_PREVIEW_CHANNEL, wake)
      .then((listener) => {
        unlisten = listener.unlisten;
        if (stopped) void unlisten();
      })
      .catch((error: unknown) => console.error('Link preview worker could not listen', error));
    wake();
  }

  return {
    wake,
    /** Waits for fetches and requested scans, excluding the idle poll. For tests. */
    idle() {
      if (isIdle()) return Promise.resolve();
      return new Promise<void>((resolve) => idle.add(resolve));
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      scanRequested = false;
      settleIdle();
      await unlisten?.();
    },
  };
}

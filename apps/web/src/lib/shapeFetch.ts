import { uuidv7 } from 'uuidv7';
import { catchUp } from './catchUp';
import {
  attachmentSyncSupported,
  commentReadsSupported,
  compatibleShapeFetch,
  notificationsSupported,
  ShapeRefusedError,
  waitForAttachmentSync,
  waitForCommentReactions,
  waitForCommentReads,
  waitForCustomProjectIcons,
  waitForGithubLinks,
  waitForGithubReleases,
  waitForLinkPreviews,
  waitForNotifications,
  waitForReminders,
} from './compatibility';
import { startupPhases } from './startupPhases';

const signalOf = (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
  init?.signal ?? (input instanceof Request ? input.signal : undefined);

/** Keep HTTP development sync from occupying every browser connection (ADR 0007). */
export const shapeFetch: typeof fetch = catchUp.follow(async (input, init) => {
  // A cold start reads the device's rows before Electric's catch-up competes for its SQLite.
  await startupPhases.waitForRemoteSync(signalOf(input, init));
  if (!import.meta.env.DEV) return compatibleShapeFetch(input, init);
  const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
  if (url.protocol !== 'http:' || url.searchParams.get('live') !== 'true')
    return compatibleShapeFetch(input, init);

  const signal = signalOf(input, init);
  // Wait on the device, where the delay consumes no connection. Throw-up requests stay fast.
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      reject(signal?.reason);
    };
    const timer = setTimeout(finish, 1000);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
  // Read from the same handle/offset without holding the connection open for new rows.
  url.searchParams.delete('live');
  url.searchParams.delete('live_sse');
  url.searchParams.delete('experimental_live_sse');
  const cursor = uuidv7();
  url.searchParams.set('cache-buster', cursor);
  const request = input instanceof Request ? new Request(url, input) : url;
  const response = await compatibleShapeFetch(request, { ...init, cache: 'no-store' });
  if (!response.ok) return response;
  // Electric validates this header for live requests. Non-live reads omit it, so supply
  // an opaque cache cursor while keeping the actual shape handle and offset unchanged.
  const headers = new Headers(response.headers);
  headers.set('electric-cursor', cursor);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
});

export const githubLinksShapeFetch: typeof fetch = async (input, init) => {
  await waitForGithubLinks(signalOf(input, init));
  return shapeFetch(input, init);
};

export const githubReleasesShapeFetch: typeof fetch = async (input, init) => {
  await waitForGithubReleases(signalOf(input, init));
  return shapeFetch(input, init);
};

/** An older server has no reactions shape: wait for one that does rather than fail the stream. */
export const commentReactionsShapeFetch: typeof fetch = async (input, init) => {
  await waitForCommentReactions(signalOf(input, init));
  return shapeFetch(input, init);
};

/** Uploaded project icons, held back the same way until the server says it keeps them. */
export const projectIconsShapeFetch: typeof fetch = async (input, init) => {
  await waitForCustomProjectIcons(signalOf(input, init));
  return shapeFetch(input, init);
};

/** Link previews (ADR 0020), held back until the server says it keeps them. */
export const linkPreviewsShapeFetch: typeof fetch = async (input, init) => {
  await waitForLinkPreviews(signalOf(input, init));
  return shapeFetch(input, init);
};

/** The user's own reminders (ADR 0021), held back until the server says it keeps them. */
export const remindersShapeFetch: typeof fetch = async (input, init) => {
  await waitForReminders(signalOf(input, init));
  return shapeFetch(input, init);
};

/** The user's own comment read state (THR-240), held back until the server says it keeps it. */
export const commentReadsShapeFetch: typeof fetch = (input, init) =>
  heldUntilSupported(input, init, waitForCommentReads, commentReadsSupported);

/** The user's activity notifications (ADR 0023), held back until the server keeps them. */
export const notificationsShapeFetch: typeof fetch = (input, init) =>
  heldUntilSupported(input, init, waitForNotifications, notificationsSupported);

/** The files on tasks and comments (ADR 0025), held back until the server syncs them. */
export const attachmentsShapeFetch: typeof fetch = (input, init) =>
  heldUntilSupported(input, init, waitForAttachmentSync, attachmentSyncSupported);

/**
 * A shape behind a capability. A cached capability can outlive a downgrade. The server is checked
 * after a 404 (`compatibleShapeFetch`), and while it no longer has the shape, Electric is kept
 * waiting through the gap.
 */
async function heldUntilSupported(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  wait: (signal?: AbortSignal | null) => Promise<void>,
  supported: () => boolean,
) {
  for (;;) {
    await wait(signalOf(input, init));
    try {
      return await shapeFetch(input, init);
    } catch (error) {
      if (!(error instanceof ShapeRefusedError) || error.status !== 404 || supported()) throw error;
      catchUp.leaveOut(input);
    }
  }
}

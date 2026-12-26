import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core';
import { z } from 'zod';
import { receiveShare, shareOwner } from './shareClaims';
import {
  fileProblemSchema,
  getIncomingShare,
  newShare,
  onInboxChange,
  pendingIncomingShares,
  refuseSharedFiles,
  type ShareError,
  shareErrorSchema,
  storeSharedFile,
} from './shareInbox';

// A local plugin in the Android project (IncomingSharesPlugin.java), ported from Catch.
const nativeFileSchema = z.object({
  id: z.uuid({ version: 'v7' }),
  name: z.string(),
  type: z.string(),
  size: z.number().nullish().default(null),
  /** Where the plugin's copy is, once all of it is there. */
  path: z.string().optional(),
  problem: fileProblemSchema.optional().catch('unreadable'),
});
const nativeShareSchema = z.object({
  id: z.uuid({ version: 'v7' }),
  title: z.string(),
  text: z.string(),
  files: z.array(nativeFileSchema).default([]),
  /** The inbox has had it. If it no longer does, it was cleared by a sign-out. */
  taken: z.boolean().default(false),
  error: shareErrorSchema.optional().catch('storage'),
});
type NativeShare = z.infer<typeof nativeShareSchema>;
type NativeFile = z.infer<typeof nativeFileSchema>;
const NativeShares = registerPlugin<{
  getPending(): Promise<unknown>;
  take(options: { id: string }): Promise<void>;
  /** Deletes the plugin's copy of a file, or stops copying it. */
  release(options: { id: string; fileId: string }): Promise<void>;
  acknowledge(options: { id: string }): Promise<void>;
  addListener(
    event: 'shareAvailable',
    listener: (event: unknown) => void,
  ): Promise<PluginListenerHandle>;
}>('IncomingShares');

/**
 * The WebView keeps blobs in a store that holds about 6% of the phone's disk, and makes room only
 * when a garbage collection finds that one is no longer used. `response.blob()` never causes one, so
 * a few long videos would fill it. Reading in pieces does, and there is a pause for it to finish.
 */
const PIECE_BYTES = 8 * 1024 ** 2;
const PAUSES_MS = [500, 1000, 2000];

async function readInPieces(body: ReadableStream<Uint8Array<ArrayBuffer>>) {
  const pieces: Blob[] = [];
  let chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (value) {
      chunks.push(value);
      length += value.length;
    }
    if (done || length >= PIECE_BYTES) {
      pieces.push(new Blob(chunks));
      chunks = [];
      length = 0;
    }
    if (done) return pieces;
  }
}

/** Moves a file into the inbox, or notes why it cannot be. */
async function moveFile(id: string, file: NativeFile & { path: string }) {
  // Streamed by the WebView, never as text over the bridge.
  const response = await fetch(Capacitor.convertFileSrc(file.path));
  const pieces = response.ok && response.body ? await readInPieces(response.body) : [];
  const blob = new Blob(pieces, { type: file.type });
  if (blob.size !== file.size) return refuseSharedFiles(id, [file.id], 'unreadable');
  return storeSharedFile(id, file.id, blob);
}

/** `moveFile`, again when it failed, for as long as somebody waits for the file. */
async function moveFilePatiently(id: string, file: NativeFile & { path: string }) {
  for (const pause of [...PAUSES_MS, null]) {
    try {
      return await moveFile(id, file);
    } catch (error) {
      if (pause === null) throw error;
      await new Promise((resolve) => setTimeout(resolve, pause));
      const share = await getIncomingShare(id);
      if (!share?.files.some((awaited) => awaited.id === file.id)) return;
    }
  }
}

/** Takes over what the plugin has of a share. The rest follows as it is copied. */
async function moveShare(share: NativeShare, fail: (error: ShareError) => void) {
  const { id, title, text, files, error } = share;
  const stored = await getIncomingShare(id);
  if (stored ? stored.complete : share.taken) return NativeShares.acknowledge({ id });
  if (!stored) {
    const refused = files.flatMap(({ name, problem }) =>
      problem ? [{ name, reason: problem }] : [],
    );
    const made = error
      ? null
      : newShare(
          {
            title,
            text,
            url: '',
            files: files
              .filter(({ problem }) => !problem)
              .map(({ id, name, type, size }) => ({ id, name, type, size, ready: false })),
            refused,
          },
          { id, userId: shareOwner() },
        );
    if (!made) {
      const reason = refused[0]?.reason;
      fail(error ?? (reason && reason !== 'many' ? reason : 'empty'));
      return NativeShares.acknowledge({ id });
    }
    await receiveShare(made);
  }
  if (!files.length) return NativeShares.acknowledge({ id });
  if (!share.taken) await NativeShares.take({ id });

  let isComing = false;
  for (const file of files) {
    const { path, problem } = file;
    const now = await getIncomingShare(id);
    if (!now || now.complete) return NativeShares.acknowledge({ id });
    const awaited = now.files.some(({ id, ready }) => id === file.id && !ready);
    if (awaited && !path && !problem) {
      isComing = true;
      continue;
    }
    if (awaited && problem) await refuseSharedFiles(id, [file.id], problem);
    else if (awaited && path)
      await moveFilePatiently(id, { ...file, path }).catch((error: unknown) => {
        // The others can still be kept, and the window waits for this one.
        console.error('Could not move a shared file', error);
        return refuseSharedFiles(id, [file.id], 'storage');
      });
    // One the person left out is here too.
    await NativeShares.release({ id, fileId: file.id });
  }
  if (!isComing) await NativeShares.acknowledge({ id });
}

/** Files that the plugin has lost with their share would be waited for forever. */
async function loseMissingFiles(shares: readonly NativeShare[]) {
  for (const { id, files } of await pendingIncomingShares())
    if (files.some(({ ready }) => !ready) && !shares.some((share) => share.id === id))
      await refuseSharedFiles(id, null, 'unreadable');
}

/**
 * Moves what Android's share menu sent from the plugin's own files into the device's inbox
 * (`shareInbox.ts`). The plugin keeps a share until it is told that the inbox has it, so an app
 * that is closed in between gets it again, under the same id. Returns how to stop.
 */
export function watchNativeShares(fail: (error: ShareError) => void) {
  if (Capacitor.getPlatform() !== 'android') return () => {};
  let stopped = false;
  let listener: PluginListenerHandle | undefined;
  let last = Promise.resolve();
  let isQueued = false;
  let isFirst = true;
  const failed = (error: unknown) => {
    console.error('Could not receive a share', error);
    fail('storage');
  };
  const check = () => {
    if (isQueued) return;
    isQueued = true;
    last = last
      .then(async () => {
        isQueued = false;
        if (stopped) return;
        const { shares } = z
          .object({ shares: z.array(nativeShareSchema) })
          .parse(await NativeShares.getPending());
        // One that cannot be moved now must not hold back the others.
        for (const share of shares) await moveShare(share, fail).catch(failed);
        if (isFirst) await loseMissingFiles(shares);
        isFirst = false;
      })
      .catch(failed);
  };
  // A share that was canceled, or a file that was left out, may still be on its way.
  const stopInbox = onInboxChange(check);
  void NativeShares.addListener('shareAvailable', (event) => {
    const { error } = z.object({ error: shareErrorSchema }).safeParse(event).data ?? {};
    if (error) fail(error);
    else check();
  })
    .then((handle) => {
      if (stopped) void handle.remove();
      else {
        listener = handle;
        check();
      }
    })
    .catch(failed);
  return () => {
    stopped = true;
    stopInbox();
    void listener?.remove();
  };
}

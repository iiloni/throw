import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core';
import { z } from 'zod';
import { receiveShare, shareOwner } from './shareClaims';
import { newShare, type ShareError, shareErrorSchema } from './shareInbox';

// A local plugin in the Android project (IncomingSharesPlugin.java), ported from Catch.
const nativeShareSchema = z.object({
  id: z.uuid({ version: 'v7' }),
  title: z.string(),
  text: z.string(),
  error: shareErrorSchema.optional().catch('storage'),
});
const NativeShares = registerPlugin<{
  getPending(): Promise<unknown>;
  acknowledge(options: { id: string }): Promise<void>;
  addListener(
    event: 'shareAvailable',
    listener: (event: unknown) => void,
  ): Promise<PluginListenerHandle>;
}>('IncomingShares');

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
  const failed = (error: unknown) => {
    console.error('Could not receive a share', error);
    fail('storage');
  };
  const check = () => {
    last = last
      .then(async () => {
        if (stopped) return;
        const { shares } = z
          .object({ shares: z.array(nativeShareSchema) })
          .parse(await NativeShares.getPending());
        for (const { id, title, text, error } of shares) {
          const share = error
            ? null
            : newShare({ title, text, url: '' }, { id, userId: shareOwner() });
          if (share) await receiveShare(share);
          else fail(error ?? 'empty');
          await NativeShares.acknowledge({ id });
        }
      })
      .catch(failed);
  };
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
    void listener?.remove();
  };
}

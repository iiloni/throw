import type { TaskAttachment, UploadStatus } from '@/lib/attachments';

/** Photos that browsers other than Safari cannot draw, and the server makes no preview of. */
const isHeic = ({ mimeType }: Pick<TaskAttachment, 'mimeType'>) =>
  mimeType === 'image/heic' || mimeType === 'image/heif';

/**
 * Whether a file is a picture in the grid. The others are cards, with room for a name: files with
 * nothing to see, and one that failed, which has to say why.
 */
export const isTile = (file: Pick<TaskAttachment, 'kind' | 'mimeType' | 'upload'>) =>
  file.upload?.state !== 'failed' &&
  (file.kind === 'video' || (file.kind === 'image' && !isHeic(file)));

/**
 * Whether the browser can show a file when it is opened. One that it cannot would be downloaded,
 * under another name when it is this device's copy, so that is saved instead.
 */
export function isViewable({ kind, mimeType }: Pick<TaskAttachment, 'kind' | 'mimeType'>) {
  if (kind === 'file') return false;
  if (kind === 'image') return !isHeic({ mimeType });
  return document.createElement(kind).canPlayType(mimeType) !== '';
}

/** Characters at a name's end that always show: its extension and what tells copies apart. */
const TAIL = 9;

/** A name in two parts, so that a long one is cut in its middle and keeps its extension. */
export function splitName(name: string): [head: string, tail: string] {
  const letters = Array.from(name);
  if (letters.length <= TAIL * 2) return [name, ''];
  return [letters.slice(0, -TAIL).join(''), letters.slice(-TAIL).join('')];
}

/** A length as players show it: `0:07`, `1:02:05`. */
export function formatDuration(ms: number) {
  const total = Math.max(0, Math.round(ms / 1000));
  const parts = [Math.floor(total / 60) % 60, total % 60].map((part) =>
    String(part).padStart(2, '0'),
  );
  const hours = Math.floor(total / 3600);
  return hours ? `${hours}:${parts.join(':')}` : parts.join(':').replace(/^0/, '');
}

const percent = (progress: number) => Math.min(99, Math.floor(progress * 100));

/** How a file stands on its way to the server, in a few words, or null when it is there. */
export function uploadText(file: Pick<TaskAttachment, 'status' | 'upload'>): string | null {
  const { upload } = file;
  if (!upload) return file.status === 'pending' ? 'Not sent from another device yet' : null;
  if (upload.state === 'failed') return upload.message;
  if (upload.state === 'waiting') return 'Waiting';
  return upload.progress >= 1 ? 'Finishing' : `Uploading ${percent(upload.progress)}%`;
}

const REASONS: Record<
  NonNullable<Extract<UploadStatus, { state: 'waiting' }>['reason']>,
  (files: string, them: string) => string
> = {
  offline: (files, them) => `${files} here. Throw will upload ${them} when you are back online.`,
  'no-storage': (files, them) =>
    `${files} here. The server has nowhere to keep ${them} yet; its operator has to add storage.`,
  'no-space': (files, them) =>
    `${files} here. The server’s disk is nearly full, so Throw will try ${them} again later.`,
  server: (files, them) =>
    `${files} here. The server could not take ${them}; Throw will try again soon.`,
};

/** Why files wait, once for all of them, or null when none waits for anything worth telling. */
export function waitingText(files: readonly Pick<TaskAttachment, 'upload'>[]): string | null {
  const reasons = files.flatMap(({ upload }) =>
    upload?.state === 'waiting' && upload.reason ? [upload.reason] : [],
  );
  const [reason] = reasons;
  if (!reason) return null;
  const count = reasons.length;
  return REASONS[reason](
    count === 1 ? '1 file is kept' : `${count} files are kept`,
    count === 1 ? 'it' : 'them',
  );
}

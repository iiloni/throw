import {
  type AttachmentLimits,
  attachmentMimeTypeSchema,
  attachmentTypeAllowed,
} from '@throw/shared';
import { api } from './api';
import { formatSize } from './fileSize';
import { getSyncStatus } from './syncStatus';

/**
 * What the server takes, asked before a file is added so that one it would refuse is refused at
 * once. The server checks again: without an answer in time, a file is added and it decides.
 */

const FRESH_MS = 60_000;
/** The longest that adding a file waits for the answer. */
const PATIENCE_MS = 3000;

const known = new Map<string, { limits: AttachmentLimits; at: number }>();
const asking = new Map<string, Promise<AttachmentLimits | null>>();

/** A workspace's limits, or those last known, or null. Never rejects. */
export async function attachmentLimits(workspaceId: string): Promise<AttachmentLimits | null> {
  const last = known.get(workspaceId);
  if (last && Date.now() - last.at < FRESH_MS) return last.limits;
  if (getSyncStatus().offline) return last?.limits ?? null;
  return (await ask(workspaceId)) ?? last?.limits ?? null;
}

/** Asks the server, or resolves with null when it does not answer in time. */
async function ask(workspaceId: string): Promise<AttachmentLimits | null> {
  let answer = asking.get(workspaceId);
  if (!answer) {
    answer = api
      .attachmentLimits(workspaceId)
      .then((limits) => {
        known.set(workspaceId, { limits, at: Date.now() });
        return limits;
      })
      .catch(() => null)
      .finally(() => asking.delete(workspaceId));
    asking.set(workspaceId, answer);
  }
  const late = new Promise<AttachmentLimits | null>((resolve) =>
    setTimeout(() => resolve(null), PATIENCE_MS),
  );
  return Promise.race([answer, late]);
}

export type RefusedFile = { name: string; reason: string };

/** What is checked of a file, which need not be here yet. */
type FileFacts = Pick<File, 'name' | 'type' | 'size'>;

/** Splits files into those the server would take and those it would not, with the reason. */
export function checkFiles<T extends FileFacts>(
  files: readonly T[],
  limits: AttachmentLimits | null,
) {
  const accepted: T[] = [];
  const refused: RefusedFile[] = [];
  let isFull = false;
  let left = limits?.quotaBytes == null ? null : Math.max(0, limits.quotaBytes - limits.usedBytes);
  for (const file of files) {
    const type = attachmentMimeTypeSchema.safeParse(file.type).data ?? 'application/octet-stream';
    const refuse = (reason: string) => refused.push({ name: file.name, reason });
    if (file.size === 0) refuse('It is empty.');
    else if (limits && file.size > limits.maxBytes)
      refuse(
        `It is ${formatSize(file.size)}, and this server takes files up to ${formatSize(limits.maxBytes)}.`,
      );
    else if (limits && !attachmentTypeAllowed(type, limits.types))
      refuse('This server does not take files of this type.');
    else if (left !== null && file.size > left) {
      isFull = true;
      refuse(
        left === 0
          ? 'The workspace has no room left for files.'
          : `It is ${formatSize(file.size)}, and the workspace has ${formatSize(left)} left for files.`,
      );
    } else {
      accepted.push(file);
      if (left !== null) left -= file.size;
    }
  }
  return { accepted, refused, isFull };
}

/** `checkFiles` by what the server says. The room left in the workspace is never an old answer. */
export async function sortFiles<T extends FileFacts>(workspaceId: string, files: readonly T[]) {
  const limits = await attachmentLimits(workspaceId);
  const sorted = checkFiles(files, limits);
  if (!limits || !sorted.isFull) return sorted;
  // Files may have been removed since.
  const now = getSyncStatus().offline ? null : await ask(workspaceId);
  return checkFiles(files, now ?? { ...limits, quotaBytes: null });
}

import { type Description, descriptionSchema } from '@throw/shared';
import { useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';
import { getSignedInUser } from './auth';
import { getServerUrl } from './serverUrl';

const draftSchema = z.object({
  document: descriptionSchema,
  baseVersion: z.string().nullable(),
  editorKey: z.string(),
  status: z.enum(['editing', 'pending', 'conflict']),
  submittedVersion: z.string().nullable(),
});
export type DescriptionDraft = z.infer<typeof draftSchema>;

const listeners = new Set<() => void>();
const prefix = (userId = getSignedInUser()?.id) => `throw-description:${getServerUrl()}:${userId}:`;
const key = (taskId: string) => `${prefix()}${taskId}`;

/** Forgets an account's drafts on this device: this page's, or another signed out. */
export function clearDescriptionDrafts(userId?: string) {
  const owned = prefix(userId);
  for (const name of Object.keys(localStorage))
    if (name.startsWith(owned)) localStorage.removeItem(name);
  for (const listener of listeners) listener();
}

function parseDraft(raw: string | null): DescriptionDraft | null {
  try {
    const parsed = draftSchema.safeParse(JSON.parse(raw ?? 'null'));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The raw stored draft, or null where the browser denies storage. */
function storedDraft(taskId: string) {
  try {
    return localStorage.getItem(key(taskId));
  } catch {
    return null;
  }
}

export function readDescriptionDraft(taskId: string): DescriptionDraft | null {
  return parseDraft(storedDraft(taskId));
}

/** Drafts survive closing the pane, reloads and refused offline writes. */
export function storeDescriptionDraft(taskId: string, draft: DescriptionDraft | null) {
  if (draft) localStorage.setItem(key(taskId), JSON.stringify(draft));
  else localStorage.removeItem(key(taskId));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

/** The stored draft's document, the same object until the draft changes. */
export function useDescriptionDraftDocument(taskId: string) {
  const raw = useSyncExternalStore(subscribe, () => storedDraft(taskId));
  return useMemo(() => parseDraft(raw)?.document, [raw]);
}

export function useDescriptionDraft(taskId: string) {
  // The raw string is a stable snapshot; parsing in getSnapshot would loop React renders.
  useSyncExternalStore(subscribe, () => storedDraft(taskId));
  return readDescriptionDraft(taskId);
}

/** Called for replayed outbox writes too, including when their pane is closed. */
export function settleDescriptionDraft(
  taskId: string,
  attempt: { document: Description; version: string },
  refused: boolean,
) {
  const draft = readDescriptionDraft(taskId);
  if (refused) {
    storeDescriptionDraft(taskId, {
      document: draft ? draft.document : attempt.document,
      baseVersion: draft?.baseVersion ?? null,
      editorKey: draft?.editorKey ?? attempt.version,
      submittedVersion: draft?.submittedVersion ?? attempt.version,
      status: 'conflict',
    });
  } else if (draft?.submittedVersion === attempt.version && draft.status === 'pending') {
    storeDescriptionDraft(taskId, null);
  }
}

export function descriptionIsStale(draft: DescriptionDraft, currentVersion: string | null) {
  return (
    draft.baseVersion !== currentVersion &&
    (draft.submittedVersion === null || draft.submittedVersion !== currentVersion)
  );
}

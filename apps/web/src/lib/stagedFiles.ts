import { uuidv7 } from 'uuidv7';
import { createStore } from './store';
import { holdUpdateReload } from './useUpdateReloadBlocked';

/**
 * Files picked for a comment that is not posted yet, by the draft they belong to. They stay in
 * memory: the comment's two places (below the thread and beside it) share them, and closing the
 * task keeps them, but a reload does not.
 */
export type StagedFile = { id: string; file: File };

const none: readonly StagedFile[] = [];
const drafts = createStore<Readonly<Record<string, readonly StagedFile[]>>>({});
let release: (() => void) | null = null;

function set(draft: string, files: readonly StagedFile[]) {
  const { [draft]: _, ...others } = drafts.get();
  const next = files.length ? { ...others, [draft]: files } : others;
  drafts.set(next);
  // They are nowhere else, so an update waits for them as it does for text.
  if (Object.keys(next).length) release ??= holdUpdateReload();
  else {
    release?.();
    release = null;
  }
}

export const useStagedFiles = (draft: string) => drafts.use()[draft] ?? none;
export const readStagedFiles = (draft: string) => drafts.get()[draft] ?? none;

export const stageFiles = (draft: string, files: readonly File[]) =>
  set(draft, [...readStagedFiles(draft), ...files.map((file) => ({ id: uuidv7(), file }))]);

export const unstageFile = (draft: string, id: string) =>
  set(
    draft,
    readStagedFiles(draft).filter((staged) => staged.id !== id),
  );

export const clearStagedFiles = (draft: string) => set(draft, none);

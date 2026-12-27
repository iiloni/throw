import { uuidv7 } from 'uuidv7';
import { createStore } from './store';
import { holdUpdateReload } from './useUpdateReloadBlocked';

/**
 * Files picked for a comment that is not posted yet, by the draft they belong to. They stay in
 * memory: the comment's two places (below the thread and beside it) share them, and closing the
 * task keeps them, but a reload does not.
 */
export type StagedFile = { id: string; file: File };
/** A file that another app is still handing over (ADR 0026). It may not say how large it is. */
export type ComingFile = { name: string; type: string; size: number | null };
export type ListedFile = { id: string; file: File | ComingFile };
export const hasArrived = (file: ListedFile): file is StagedFile => file.file instanceof File;

type Draft = {
  files: readonly StagedFile[];
  /** How many times files are being checked before they join it. */
  checking: number;
};

const empty: Draft = { files: [], checking: 0 };
const drafts = createStore<Readonly<Record<string, Draft>>>({});
/** Raised each time a draft is cleared, for files that were still being checked for it. */
const cleared = new Map<string, number>();
let release: (() => void) | null = null;

const read = (draft: string) => drafts.get()[draft] ?? empty;

function change(draft: string, changes: Partial<Draft>) {
  const { [draft]: current = empty, ...others } = drafts.get();
  const next = { ...current, ...changes };
  const all = next.files.length || next.checking ? { ...others, [draft]: next } : others;
  drafts.set(all);
  // They are nowhere else, so an update waits for them as it does for text.
  if (Object.keys(all).length) release ??= holdUpdateReload();
  else {
    release?.();
    release = null;
  }
}

export const useStagedFiles = (draft: string) => (drafts.use()[draft] ?? empty).files;
/** Whether files are still being checked for the draft, which must not be sent without them. */
export const useIsStaging = (draft: string) => (drafts.use()[draft] ?? empty).checking > 0;
export const readStagedFiles = (draft: string) => read(draft).files;
/** Whether the draft has files, or some that are still being checked for it. */
export const holdsFiles = (draft: string) => {
  const { files, checking } = read(draft);
  return files.length > 0 || checking > 0;
};

export const stageFiles = (draft: string, files: readonly File[]) =>
  change(draft, {
    files: [...read(draft).files, ...files.map((file) => ({ id: uuidv7(), file }))],
  });

/** Stages what `check` accepts, unless the draft was sent or cancelled meanwhile. */
export async function stageChecked(draft: string, check: Promise<readonly File[]>) {
  const before = cleared.get(draft);
  const isOpen = () => cleared.get(draft) === before;
  change(draft, { checking: read(draft).checking + 1 });
  try {
    const files = await check;
    if (isOpen()) stageFiles(draft, files);
  } finally {
    if (isOpen()) change(draft, { checking: read(draft).checking - 1 });
  }
}

export const unstageFile = (draft: string, id: string) =>
  change(draft, { files: read(draft).files.filter((staged) => staged.id !== id) });

export function clearStagedFiles(draft: string) {
  cleared.set(draft, (cleared.get(draft) ?? 0) + 1);
  change(draft, empty);
}

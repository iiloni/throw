import { toast } from 'sonner';
import { type RefusedFile, sortFiles } from './attachmentLimits';
import { addAttachment } from './attachments';
import { haptics } from './haptics';
import { createStore } from './store';

/** Tells the user which files were left out, in one message however many there are. */
export function tellRefused(refused: readonly RefusedFile[]) {
  const [first] = refused;
  if (!first) return;
  haptics.warning();
  const reasons = new Set(refused.map(({ reason }) => reason));
  toast.error(
    refused.length === 1
      ? `“${first.name}” was not attached`
      : `${refused.length} files were not attached`,
    {
      description: reasons.size === 1 ? first.reason : `“${first.name}”: ${first.reason}`,
      duration: 8000,
    },
  );
}

/** The files that the server would take. The user is told of the others. */
export async function acceptFiles(workspaceId: string, files: readonly File[]) {
  if (!files.length) return [];
  const { accepted, refused } = await sortFiles(workspaceId, files);
  tellRefused(refused);
  return accepted;
}

/** A file just added here, for the list that has it to bring into view. */
export const addedFile = createStore<string | null>(null);
/** How long a list has to do so. The task can have been closed, and must not scroll once reopened. */
const REVEAL_MS = 3000;

function reveal(id: string) {
  addedFile.set(id);
  setTimeout(() => {
    if (addedFile.get() === id) addedFile.set(null);
  }, REVEAL_MS);
}

/**
 * Adds files that were accepted, in order. Resolves with the ids of those the device kept, and with
 * the files that it could not, of which the user is told. `fileIds` are the ids they get, if it matters, and `note` ends what the user is told.
 */
export async function addFiles(
  taskId: string,
  files: readonly File[],
  commentId: string | null = null,
  fileIds: readonly string[] = [],
  note = '',
) {
  const ids: string[] = [];
  const failed: File[] = [];
  const refused: RefusedFile[] = [];
  for (const [index, file] of files.entries()) {
    try {
      ids.push(await addAttachment(taskId, file, commentId, fileIds[index]));
    } catch (error) {
      failed.push(file);
      refused.push({
        name: file.name,
        reason: `${error instanceof Error ? error.message : 'This device could not keep it.'}${note}`,
      });
    }
  }
  tellRefused(refused);
  return { ids, failed };
}

/** Whether something is being written, which a list of files must not scroll away. */
const isWriting = () =>
  document.activeElement instanceof HTMLElement &&
  (document.activeElement.isContentEditable ||
    document.activeElement.matches('input:not([type="file"]), textarea'));

/** Attaches files to a task, and shows them there. */
export async function attachToTask(
  task: { id: string; workspaceId: string },
  files: readonly File[],
) {
  const { ids } = await addFiles(task.id, await acceptFiles(task.workspaceId, files));
  const last = ids.at(-1);
  if (!last) return;
  haptics.success();
  if (isWriting()) toast(ids.length === 1 ? 'File attached' : `${ids.length} files attached`);
  else reveal(last);
}

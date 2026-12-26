import { toast } from 'sonner';
import { attachmentLimits, checkFiles, type RefusedFile } from './attachmentLimits';
import { addAttachment } from './attachments';
import { haptics } from './haptics';
import { createStore } from './store';

/** Tells the user which files were left out, in one message however many there are. */
function tellRefused(refused: readonly RefusedFile[]) {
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
  const { accepted, refused } = checkFiles(files, await attachmentLimits(workspaceId));
  tellRefused(refused);
  return accepted;
}

/** A file just added here, for the list that has it to bring into view. */
export const addedFile = createStore<string | null>(null);

/** Adds files that were accepted, in order. Resolves with the ids of those the device kept. */
export async function addFiles(
  taskId: string,
  files: readonly File[],
  commentId: string | null = null,
) {
  const ids: string[] = [];
  const refused: RefusedFile[] = [];
  for (const file of files) {
    try {
      ids.push(await addAttachment(taskId, file, commentId));
    } catch (error) {
      refused.push({
        name: file.name,
        reason: error instanceof Error ? error.message : 'This device could not keep it.',
      });
    }
  }
  tellRefused(refused);
  return ids;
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
  const ids = await addFiles(task.id, await acceptFiles(task.workspaceId, files));
  const last = ids.at(-1);
  if (!last) return;
  haptics.success();
  if (isWriting()) toast(ids.length === 1 ? 'File attached' : `${ids.length} files attached`);
  else addedFile.set(last);
}

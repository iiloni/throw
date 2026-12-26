import type { TaskAttachment } from '@/lib/attachments';
import { createStore } from '@/lib/store';
import { isTile, isViewable } from '../TaskFiles/fileText';

/** The file that was opened, and the list it was opened from, as it was then. */
export type OpenedFile = { file: TaskAttachment; files: readonly TaskAttachment[] };

export const openedFile = createStore<OpenedFile | null>(null);

/**
 * Whether a file can be opened from here: the server has it, or this device does. One that another
 * device has not sent yet can only be waited for.
 */
export const canOpen = ({ status, upload }: Pick<TaskAttachment, 'status' | 'upload'>) =>
  status === 'ready' || upload !== null;

/** The files of a list that the viewer shows, in the order the list shows them. */
export function viewableFiles(files: readonly TaskAttachment[]) {
  const shown = files.filter((file) => isViewable(file) && canOpen(file));
  return [...shown.filter(isTile), ...shown.filter((file) => !isTile(file))];
}

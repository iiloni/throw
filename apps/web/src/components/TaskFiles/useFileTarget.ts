import { type RefObject, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { droppedFiles, pastedFiles } from '@/lib/pickFiles';

/** Marks what takes files. The innermost one around the pointer or the caret gets them. */
export const FILE_TARGET = 'data-file-target';
const ZONE = `[${FILE_TARGET}]`;

/** Firefox repeats `dragover` about three times a second while the pointer rests. */
const REST_MS = 1000;

const elementOf = (target: EventTarget | null) => (target instanceof Element ? target : null);

/**
 * Has the element `ref`, marked with `FILE_TARGET`, take files that are dropped on it or pasted
 * in it. Returns whether files are held over it.
 *
 * It listens on the window, ahead of everything: the text editor would take the event for itself.
 * Only drags from outside the page count, as a browser offers any picture of the page as a file.
 * The board's own drags are pointer gestures and never come here.
 */
export function useFileTarget(
  ref: RefObject<HTMLElement | null>,
  {
    enabled,
    isPage = false,
    onFiles,
    onNear,
  }: {
    enabled: boolean;
    /** Takes what is pasted while nothing has focus, and keeps a file dropped beside every target
     * from replacing the app with the file. */
    isPage?: boolean;
    onFiles: (files: File[]) => void;
    /** Files are over the page, or about to be picked. */
    onNear?: () => void;
  },
) {
  const [isOver, setOver] = useState(false);
  const latest = useRef({ onFiles, onNear });
  latest.current = { onFiles, onNear };
  useEffect(() => {
    if (!enabled) return;
    let isOwnDrag = false;
    let rest: ReturnType<typeof setTimeout> | undefined;
    let near = false;
    const clear = () => {
      clearTimeout(rest);
      near = false;
      setOver(false);
    };
    const reachable = () => ref.current !== null && !ref.current.closest('[inert]');
    const holdsFiles = (event: DragEvent) =>
      !isOwnDrag && (event.dataTransfer?.types.includes('Files') ?? false);
    const onDragStart = () => {
      isOwnDrag = true;
    };
    // Its element can be gone by the end, as text moved in the editor is, and then sends no
    // `dragend`. A pointer that moves, or a drop, says the same.
    const onDragEnd = () => {
      isOwnDrag = false;
    };
    const onDrag = (event: DragEvent) => {
      if (!holdsFiles(event) || !reachable()) return;
      const zone = elementOf(event.target)?.closest(ZONE) ?? null;
      if (zone === ref.current) {
        event.preventDefault();
        event.stopPropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
        if (!near) latest.current.onNear?.();
        near = true;
        setOver(true);
        clearTimeout(rest);
        rest = setTimeout(clear, REST_MS);
        return;
      }
      clear();
      if (zone || !isPage) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
    };
    const onDragLeave = (event: DragEvent) => {
      // It left the window.
      if (event.relatedTarget === null) clear();
    };
    const onDrop = (event: DragEvent) => {
      const isFiles = holdsFiles(event);
      onDragEnd();
      if (!isFiles || !reachable()) return;
      clear();
      const zone = elementOf(event.target)?.closest(ZONE) ?? null;
      if (zone !== ref.current) {
        if (!zone && isPage) event.preventDefault();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const { files, folders } = droppedFiles(event.dataTransfer);
      if (folders)
        toast.error(folders === 1 ? 'A folder was not attached' : 'Folders were not attached', {
          description: 'Open it and pick the files in it, or attach a ZIP of it.',
        });
      if (files.length) latest.current.onFiles(files);
    };
    const onPaste = (event: ClipboardEvent) => {
      if (event.defaultPrevented || !reachable()) return;
      const target = elementOf(event.target);
      const zone = target?.closest(ZONE) ?? null;
      if (zone !== ref.current && !(isPage && target === document.body)) return;
      const files = pastedFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.onFiles(files);
    };
    window.addEventListener('dragstart', onDragStart, true);
    window.addEventListener('dragend', onDragEnd, true);
    window.addEventListener('pointermove', onDragEnd, true);
    window.addEventListener('dragenter', onDrag, true);
    window.addEventListener('dragover', onDrag, true);
    window.addEventListener('dragleave', onDragLeave, true);
    window.addEventListener('drop', onDrop, true);
    window.addEventListener('paste', onPaste, true);
    return () => {
      clear();
      window.removeEventListener('dragstart', onDragStart, true);
      window.removeEventListener('dragend', onDragEnd, true);
      window.removeEventListener('pointermove', onDragEnd, true);
      window.removeEventListener('dragenter', onDrag, true);
      window.removeEventListener('dragover', onDrag, true);
      window.removeEventListener('dragleave', onDragLeave, true);
      window.removeEventListener('drop', onDrop, true);
      window.removeEventListener('paste', onPaste, true);
    };
  }, [enabled, isPage, ref]);
  return isOver;
}

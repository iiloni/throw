/** Which of the system's pickers to open: its photo library, or any file. */
export type PickerKind = 'media' | 'files';

/**
 * iPhones and iPads turn a HEIC photo into a JPEG only for a page that names formats and leaves
 * HEIC out; `image/*` can hand over the original, which other browsers cannot draw. Elsewhere,
 * naming formats would hide such photos from the picker instead.
 */
function mediaTypes() {
  const isAppleTouch =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.userAgent.includes('Macintosh') && navigator.maxTouchPoints > 1);
  return isAppleTouch ? 'image/jpeg,image/png,image/gif,image/webp,video/*' : 'image/*,video/*';
}

/**
 * Opens a picker of the system's own, which has to be within a tap or a key press. Resolves with
 * what was picked, or with nothing. The input is in no component, so that it outlives a panel that
 * closes while the picker is open.
 */
export function pickFiles(kind: PickerKind): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    if (kind === 'media') input.accept = mediaTypes();
    input.hidden = true;
    const done = () => {
      input.remove();
      resolve([...(input.files ?? [])]);
    };
    input.addEventListener('change', done);
    input.addEventListener('cancel', done);
    document.body.append(input);
    input.click();
  });
}

const pad = (value: number) => String(value).padStart(2, '0');

/** Browsers name every pasted picture `image.png`. The time tells several of them apart. */
function named(file: File, index: number, now: Date) {
  if (!/^image\.\w+$/.test(file.name)) return file;
  const extension = file.name.slice(file.name.lastIndexOf('.'));
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join('.');
  const name = `Pasted image ${date} ${time}${index ? ` (${index + 1})` : ''}${extension}`;
  return new File([file], name, { type: file.type, lastModified: file.lastModified });
}

type Clipboard = Pick<DataTransfer, 'files' | 'getData'>;

/**
 * The files in a paste, or none when it is text. Copying from a document or a spreadsheet adds a
 * picture of the text, and some systems add the names of copied files as text.
 */
export function pastedFiles(clipboard: Clipboard | null, now = new Date()): File[] {
  const files = [...(clipboard?.files ?? [])];
  if (!files.length || !clipboard) return [];
  const lines = clipboard
    .getData('text/plain')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.every((line) => files.some((file) => line.endsWith(file.name)))) return [];
  return files.map((file, index) => named(file, index, now));
}

/** The files in a drop. Folders are left out, as a browser gives nothing to read for one. */
export function droppedFiles(data: DataTransfer | null) {
  const folders = new Set<string>();
  for (const item of data?.items ?? []) {
    const entry = item.kind === 'file' ? item.webkitGetAsEntry?.() : null;
    if (entry?.isDirectory) folders.add(entry.name);
  }
  const files = [...(data?.files ?? [])].filter((file) => !folders.has(file.name));
  return { files, folders: folders.size };
}

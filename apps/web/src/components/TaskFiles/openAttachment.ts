import { Capacitor } from '@capacitor/core';
import { toast } from 'sonner';
import { findAttachmentLink, findAttachmentSource, type TaskAttachment } from '@/lib/attachments';
import { openedFile } from '../MediaViewer/viewer';
import { isViewable } from './fileText';

const isNative = Capacitor.isNativePlatform();

/**
 * Whether a file can be saved from here. The Android app has the phone's browser do that, which
 * reads only what the server has.
 */
export const canSave = ({ status, upload }: TaskAttachment) =>
  status === 'ready' || (!isNative && upload !== null);

const unavailable = () =>
  toast.error('The file could not be saved', {
    description: 'It is on the server, which does not answer. Try again when you are back online.',
  });

/** What a tap on a file does: the viewer shows it, or it is saved where there is nothing to show. */
export function openAttachment(file: TaskAttachment, files: readonly TaskAttachment[]) {
  if (isViewable(file)) openedFile.set({ file, files });
  else void saveAttachment(file);
}

/** Saves a file to the device, under its name. */
export async function saveAttachment(file: TaskAttachment) {
  const find = isNative ? findAttachmentLink(file) : findAttachmentSource(file, 'original');
  const url = await find.catch(() => null);
  if (!url) return void unavailable();
  if (isNative) return void window.open(`${url}&download=true`, '_blank');
  const link = document.createElement('a');
  link.href = url.startsWith('blob:') ? url : `${url}&download=true`;
  link.download = file.name;
  link.click();
}

import { Capacitor } from '@capacitor/core';
import { toast } from 'sonner';
import { findAttachmentLink, findAttachmentSource, type TaskAttachment } from '@/lib/attachments';
import { isViewable } from './fileText';

const isNative = Capacitor.isNativePlatform();

/**
 * Whether a file can be read from here. The Android app hands files to the phone's browser, which
 * reads only what the server has.
 */
export const canRead = ({ status, upload }: TaskAttachment) =>
  status === 'ready' || (!isNative && upload !== null);

const unavailable = () =>
  toast.error('The file could not be opened', {
    description: 'It is on the server, which does not answer. Try again when you are back online.',
  });

/**
 * Shows a file that was tapped. **The full-screen viewer goes here:** every tile and card comes
 * through this, with the files of the same list to page between. Until then the browser shows it.
 */
export async function openAttachment(file: TaskAttachment, _files: readonly TaskAttachment[]) {
  if (!isViewable(file)) return saveAttachment(file);
  if (isNative) {
    const link = await findAttachmentLink(file).catch(() => null);
    if (link) window.open(link, '_blank');
    else unavailable();
    return;
  }
  // Opened within the tap, as a browser blocks a window that comes after waiting for the link.
  const tab = window.open('', '_blank');
  if (tab) tab.opener = null;
  const url = await findAttachmentSource(file, 'original').catch(() => null);
  if (url && tab) return tab.location.replace(url);
  tab?.close();
  if (!url) return void unavailable();
  toast.error('The browser blocked the new tab', {
    description: 'Allow pop-ups for Throw, or save the file from its menu.',
  });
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

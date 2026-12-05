import { api } from './api';
import { awaitProjectIconTxid } from './collections';

function toBase64(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/**
 * Uploads an image `prepareProjectIcon` made as the project's icon, and waits until this device
 * has it, so the picker shows the new icon in place of its preview. Needs a connection: the
 * server checks and stores the image, and it syncs to devices from there.
 */
export async function uploadProjectIcon(projectId: string, image: Blob) {
  const { txid } = await api.setProjectIcon(projectId, { data: await toBase64(image) });
  if (txid !== null) await awaitProjectIconTxid(txid);
}

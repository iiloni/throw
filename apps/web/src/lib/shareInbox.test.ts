// @vitest-environment node
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { uuidv7 } from 'uuidv7';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addIncomingShare,
  awaitSharedFiles,
  captureWebShare,
  claimIncomingShare,
  clearIncomingShares,
  dropSharedFiles,
  finishIncomingShare,
  getIncomingShare,
  type IncomingShare,
  MAX_SHARED_FILE_SIZE,
  MAX_SHARED_FILES,
  newShare,
  onInboxChange,
  pendingIncomingShares,
  readSharedFiles,
  refuseSharedFiles,
  storeSharedFile,
  takeRefusedFiles,
} from './shareInbox';

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  // It reaches the tests in other threads.
  vi.stubGlobal('BroadcastChannel', undefined);
});

const share = (text = 'Words', userId: string | null = null) =>
  newShare({ title: '', text, url: '' }, { userId }) as IncomingShare;
async function kept(text?: string, userId?: string) {
  const { id } = await addIncomingShare(share(text, userId));
  return id;
}

/** A share with files that have not arrived. */
async function coming(names: string[], userId: string | null = 'one') {
  const files = names.map((name) => ({
    id: uuidv7(),
    name,
    type: 'text/plain',
    size: null,
    ready: false,
  }));
  const made = newShare({ title: '', text: '', url: '', files }, { userId }) as IncomingShare;
  await addIncomingShare(made);
  return { id: made.id, fileIds: files.map(({ id }) => id) };
}
/** Everything in the database, the bytes of files included. */
async function records(): Promise<{ id: string }[]> {
  const db = await new Promise<IDBDatabase>((resolve) => {
    const request = indexedDB.open('throw-incoming-shares');
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise((resolve) => {
      const request = db.transaction('shares').objectStore('shares').getAll();
      request.onsuccess = () => resolve(request.result);
    });
  } finally {
    db.close();
  }
}

describe('what a share may hold', () => {
  it('keeps text as it was sent, markup and all', () => {
    const text = '<b>Bold</b> [link](javascript:alert(1))\n\tأهلاً 👋';
    expect(share(text)).toMatchObject({ text, files: [], userId: null, complete: false });
  });

  it('drops what the server could not store', () => {
    expect(share('a\u0000b\u0007c\ud800d\r\ne\rf').text).toBe('abcd\ne\nf');
  });

  it('limits every part, without cutting a character in half', () => {
    const long = newShare({
      title: '👋'.repeat(5000),
      text: '👋'.repeat(50_000),
      url: 'x'.repeat(9000),
    });
    expect(long?.title.length).toBeLessThanOrEqual(2001);
    expect(long?.text.length).toBeLessThanOrEqual(20_001);
    expect(long?.url.length).toBeLessThanOrEqual(8001);
    for (const part of [long?.title, long?.text]) expect(part).toMatch(/^(👋)+…$/u);
  });

  it('keeps the address after words that are too long', () => {
    const url = 'https://example.com/page#:~:text=word';
    const { text } = share(`"${'word '.repeat(10_000)}"\n${url}`);
    expect(text.length).toBeLessThan(21_000);
    expect(text.endsWith(`…\n${url}`)).toBe(true);
  });

  it('is nothing without words', () => {
    expect(newShare({ title: ' ', text: '\n\u0000', url: '' })).toBeNull();
  });
});

describe('the inbox', () => {
  it('keeps the first of two deliveries', async () => {
    const first = share('First');
    await addIncomingShare(first);
    expect(await addIncomingShare({ ...first, text: 'Again' })).toMatchObject({ text: 'First' });
    await claimIncomingShare(first.id, 'one');
    await finishIncomingShare(first.id, 'one', true);
    expect(await addIncomingShare(first)).toMatchObject({ complete: true, text: '' });
    expect(await pendingIncomingShares()).toEqual([]);
  });

  it('gives a share to one account only', async () => {
    const id = await kept();
    const claims = await Promise.all([
      claimIncomingShare(id, 'one'),
      claimIncomingShare(id, 'two'),
    ]);
    expect(claims.map((claim) => claim?.userId)).toEqual(['one', 'one']);
    await finishIncomingShare(id, 'two', false);
    expect(await getIncomingShare(id)).toMatchObject({ complete: false, text: 'Words' });
  });

  it('leaves a receipt without the content', async () => {
    const id = await kept('Private', 'one');
    await finishIncomingShare(id, 'one', false);
    expect(await getIncomingShare(id)).toMatchObject({ complete: true, userId: 'one', text: '' });
    // Saved is saved: a later cancel in another tab changes nothing.
    await finishIncomingShare(id, 'one', true);
    expect(await getIncomingShare(id)).toMatchObject({ dismissed: false });
  });

  it('does not bring back a share that was cleared', async () => {
    const id = await kept('Private', 'one');
    await clearIncomingShares('one');
    expect(await finishIncomingShare(id, 'one', true)).toBeNull();
    expect(await claimIncomingShare(id, 'two')).toBeNull();
    expect(await getIncomingShare(id)).toBeNull();
  });

  it('clears what one account had, and what nobody had taken if asked', async () => {
    const own = await kept('Own', 'one');
    const other = await kept('Other', 'two');
    const unclaimed = await kept('Nobody’s');
    await clearIncomingShares('one');
    expect((await pendingIncomingShares()).map(({ id }) => id)).toEqual([other, unclaimed]);
    expect(await getIncomingShare(own)).toBeNull();
    await clearIncomingShares('one', { unclaimed: true });
    expect((await pendingIncomingShares()).map(({ id }) => id)).toEqual([other]);
  });

  it('skips a share it cannot read', async () => {
    const id = await kept();
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('throw-incoming-shares');
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise<void>((resolve) => {
      const tx = db.transaction('shares', 'readwrite');
      tx.objectStore('shares').put({ id: 'from-a-later-version' });
      tx.oncomplete = () => resolve();
    });
    db.close();
    expect((await pendingIncomingShares()).map((pending) => pending.id)).toEqual([id]);
  });
});

describe('shared files', () => {
  it('takes no paths and no tricks from their names', async () => {
    const names = [
      '../../databases/private.txt',
      'C:\\Users\\me\\a.txt',
      'invoice\u202efdp.exe',
      'a\u0000b.txt',
      '..',
      '',
      `${'x'.repeat(400)}.jpeg`,
    ];
    const { id } = await coming(names);
    const files = (await getIncomingShare(id))?.files.map(({ name }) => name) ?? [];
    expect(files.slice(0, 6)).toEqual([
      'private.txt',
      'a.txt',
      'invoicefdp.exe',
      'ab.txt',
      'Attachment',
      'Attachment',
    ]);
    expect(files[6]).toHaveLength(255);
    expect(files[6]).toMatch(/x\.jpeg$/);
  });

  it('keeps each as it arrives, and tells of it', async () => {
    const { id, fileIds } = await coming(['a.txt', 'b.txt']);
    const [first = '', second = ''] = fileIds;
    const heard = vi.fn();
    const stop = onInboxChange(heard);
    expect(await storeSharedFile(id, first, new Blob(['words']))).toBe(true);
    stop();
    expect(heard).toHaveBeenCalledOnce();
    expect((await getIncomingShare(id))?.files).toMatchObject([
      { id: first, size: 5, ready: true },
      { id: second, size: null, ready: false },
    ]);
    // A second delivery changes nothing.
    await storeSharedFile(id, first, new Blob(['others']));
    const blobs = await readSharedFiles([first, second]);
    expect([...blobs.keys()]).toEqual([first]);
    expect(await blobs.get(first)?.text()).toBe('words');
  });

  it('leaves out what cannot be kept, once told, and keeps the rest', async () => {
    const { id, fileIds } = await coming(['a.txt', 'blank.txt', 'lost.txt']);
    const [first = '', blank = '', lost = ''] = fileIds;
    await storeSharedFile(id, first, new Blob(['words']));
    await storeSharedFile(id, blank, new Blob([]));
    // Only those that have not arrived.
    await refuseSharedFiles(id, null, 'unreadable');
    expect((await getIncomingShare(id))?.files.map((file) => file.id)).toEqual([first]);
    expect(await takeRefusedFiles(id)).toEqual([
      { name: 'blank.txt', reason: 'blank' },
      { name: 'lost.txt', reason: 'unreadable' },
    ]);
    expect(await takeRefusedFiles(id)).toEqual([]);
    expect(await storeSharedFile(id, lost, new Blob(['late']))).toBe(true);
    expect((await readSharedFiles([lost])).size).toBe(0);
  });

  it('says when the device has no room', async () => {
    const { id, fileIds } = await coming(['a.txt']);
    const put = IDBObjectStore.prototype.put;
    const full = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value,
    ) {
      if (value.blob) throw new DOMException('Full', 'QuotaExceededError');
      return put.call(this, value);
    });
    await storeSharedFile(id, fileIds[0] ?? '', new Blob(['words']));
    full.mockRestore();
    expect(await takeRefusedFiles(id)).toEqual([{ name: 'a.txt', reason: 'full' }]);
  });

  it('leaves nothing on the device of a share that is over', async () => {
    const over: [string, (id: string, fileIds: string[]) => Promise<unknown>][] = [
      ['canceled', (id) => finishIncomingShare(id, 'one', true)],
      ['left out', (id, fileIds) => dropSharedFiles(id, fileIds)],
      ['signed out', () => clearIncomingShares('one')],
    ];
    for (const [how, end] of over) {
      const { id, fileIds } = await coming(['a.txt', 'b.txt']);
      const [first = '', second = ''] = fileIds;
      await storeSharedFile(id, first, new Blob(['private']));
      await end(id, fileIds);
      // One that was still on its way.
      await storeSharedFile(id, second, new Blob(['private']));
      const left = (await records()).map((record) => record.id);
      expect(left, how).not.toContain(first);
      expect(left, how).not.toContain(second);
    }
  });

  it('keeps another account’s files when one signs out', async () => {
    const own = await coming(['own.txt'], 'one');
    const other = await coming(['other.txt'], 'two');
    for (const { id, fileIds } of [own, other])
      await storeSharedFile(id, fileIds[0] ?? '', new Blob(['words']));
    await clearIncomingShares('one', { unclaimed: true });
    expect((await records()).map(({ id }) => id).sort()).toEqual(
      [other.id, ...other.fileIds].sort(),
    );
  });

  it('opens a share that the version before stored', async () => {
    await kept();
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = indexedDB.open('throw-incoming-shares', 1);
      request.onsuccess = () => resolve(request.result);
    });
    const id = uuidv7();
    const old = { id, title: '', text: 'Old', url: '', files: [], userId: 'one', complete: false };
    await new Promise<void>((resolve) => {
      const tx = db.transaction('shares', 'readwrite');
      tx.objectStore('shares').put(old);
      tx.oncomplete = () => resolve();
    });
    db.close();
    expect(await getIncomingShare(id)).toEqual({ ...old, refused: [], saved: false, failures: 0 });
  });
});

describe('the web share target', () => {
  const capture = async (form: FormData) => {
    const share = await captureWebShare(form);
    if (!('id' in share)) throw new Error(share.error);
    return share;
  };
  /** A file that says it is `size` bytes. */
  const sized = (name: string, size: number) => {
    const file = new File(['x'], name);
    Object.defineProperty(file, 'size', { value: size });
    return file;
  };
  /** A form whose files are these very objects: `FormData` makes others. */
  const withFiles = (...files: File[]) => {
    const form = new FormData();
    form.getAll = (name) => (name === 'files' ? files : []);
    return form;
  };

  it('keeps each delivery as a share of its own', async () => {
    const form = new FormData();
    form.set('title', 'Example');
    form.set('url', 'https://example.com');
    const { id } = await capture(form);
    expect(await getIncomingShare(id)).toMatchObject({
      title: 'Example',
      text: '',
      url: 'https://example.com',
    });
    expect((await capture(form)).id).not.toBe(id);
  });

  it('keeps nothing of an empty one', async () => {
    const form = new FormData();
    form.set('text', '  ');
    form.set('title', new File(['x'], 'x.txt'));
    form.append('files', new File([], ''));
    expect(await captureWebShare(form)).toEqual({ error: 'empty' });
    expect(await pendingIncomingShares()).toEqual([]);
  });

  it('lists the files before it has stored them', async () => {
    const form = new FormData();
    form.set('text', 'Look');
    form.append('files', new File(['photo'], 'a.jpg', { type: 'image/jpeg' }));
    form.append('files', new File(['words'], 'b.txt', { type: 'text/plain' }));
    const { id, stored } = await capture(form);
    expect(await getIncomingShare(id)).toMatchObject({
      text: 'Look',
      files: [{ name: 'a.jpg', type: 'image/jpeg', size: 5 }, { name: 'b.txt' }],
    });
    await stored;
    const files = (await getIncomingShare(id))?.files ?? [];
    expect(files.map(({ ready }) => ready)).toEqual([true, true]);
    expect((await readSharedFiles(files.map((file) => file.id))).size).toBe(2);
  });

  it('refuses what is too large or too much, and keeps the rest', async () => {
    const many = Array.from(
      { length: MAX_SHARED_FILES + 1 },
      (_, n) => new File(['x'], `${n}.txt`),
    );
    const { id, stored } = await capture(
      withFiles(sized('huge.mp4', MAX_SHARED_FILE_SIZE + 1), new File([], 'blank.txt'), ...many),
    );
    await stored;
    const share = await getIncomingShare(id);
    expect(share?.files).toHaveLength(MAX_SHARED_FILES);
    expect(share?.refused).toEqual([
      { name: 'huge.mp4', reason: 'large' },
      { name: 'blank.txt', reason: 'blank' },
      { name: `${MAX_SHARED_FILES}.txt`, reason: 'many' },
    ]);
    // With nothing left there is no share.
    const huge = withFiles(sized('huge.mp4', MAX_SHARED_FILE_SIZE + 1));
    expect(await captureWebShare(huge)).toEqual({ error: 'large' });
  });

  it('gives up files that the worker did not live to store', async () => {
    const { id } = await coming(['a.txt']);
    await awaitSharedFiles(id);
    expect(await getIncomingShare(id)).toMatchObject({
      files: [],
      refused: [{ name: 'a.txt', reason: 'unreadable' }],
    });
  });

  it('does not give up files that are still being stored', async () => {
    const form = new FormData();
    form.append('files', new File(['photo'], 'a.jpg', { type: 'image/jpeg' }));
    const { id } = await capture(form);
    await awaitSharedFiles(id);
    expect(await getIncomingShare(id)).toMatchObject({ files: [{ ready: true }], refused: [] });
  });
});

// @vitest-environment node
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addIncomingShare,
  captureWebShare,
  claimIncomingShare,
  clearIncomingShares,
  finishIncomingShare,
  getIncomingShare,
  type IncomingShare,
  newShare,
  pendingIncomingShares,
} from './shareInbox';

beforeEach(() => vi.stubGlobal('indexedDB', new IDBFactory()));

const share = (text = 'Words', userId: string | null = null) =>
  newShare({ title: '', text, url: '' }, { userId }) as IncomingShare;
async function kept(text?: string, userId?: string) {
  const { id } = await addIncomingShare(share(text, userId));
  return id;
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

describe('the web share target', () => {
  it('keeps each delivery as a share of its own', async () => {
    const form = new FormData();
    form.set('title', 'Example');
    form.set('url', 'https://example.com');
    const id = (await captureWebShare(form)) ?? '';
    expect(await getIncomingShare(id)).toMatchObject({
      title: 'Example',
      text: '',
      url: 'https://example.com',
    });
    expect(await captureWebShare(form)).not.toBe(id);
  });

  it('keeps nothing of an empty one', async () => {
    const form = new FormData();
    form.set('text', '  ');
    form.set('title', new File(['x'], 'x.txt'));
    expect(await captureWebShare(form)).toBeNull();
    expect(await pendingIncomingShares()).toEqual([]);
  });
});

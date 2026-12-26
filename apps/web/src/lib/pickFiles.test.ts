import { afterEach, expect, it, vi } from 'vitest';
import { droppedFiles, pastedFiles, pickFiles } from './pickFiles';

const file = (name: string, type = 'image/png') => new File(['x'], name, { type });
const clipboard = (files: File[], text = '') =>
  ({ files, getData: () => text }) as unknown as DataTransfer;
const noon = new Date(2026, 2, 4, 12, 5, 9);

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

it('names pasted pictures by the time, and tells several apart', () => {
  const names = pastedFiles(clipboard([file('image.png'), file('image.png')]), noon).map(
    ({ name }) => name,
  );
  expect(names).toEqual([
    'Pasted image 2026-03-04 12.05.09.png',
    'Pasted image 2026-03-04 12.05.09 (2).png',
  ]);
  expect(pastedFiles(clipboard([file('diagram.png')]), noon)[0]?.name).toBe('diagram.png');
});

it('leaves pasted text to the editor, also when a picture of it comes along', () => {
  expect(pastedFiles(clipboard([], 'Some words'))).toEqual([]);
  expect(pastedFiles(clipboard([file('image.png')], 'A1\tB1'))).toEqual([]);
  expect(pastedFiles(null)).toEqual([]);
  // A file manager copies the file's path as text beside it.
  expect(pastedFiles(clipboard([file('plan.pdf')], '/home/me/plan.pdf'))).toHaveLength(1);
});

it('leaves folders out of a drop', () => {
  const data = {
    files: [file('a.png'), file('Photos', '')],
    items: [
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false, name: 'a.png' }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true, name: 'Photos' }) },
      { kind: 'string' },
    ],
  } as unknown as DataTransfer;
  const { files, folders } = droppedFiles(data);
  expect(files.map(({ name }) => name)).toEqual(['a.png']);
  expect(folders).toBe(1);
});

/** Opens the picker, and answers with its input. */
function open(kind: 'media' | 'files') {
  const picked = pickFiles(kind);
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  return { picked, input };
}

it('resolves with what was picked, and with nothing when it was cancelled', async () => {
  const { picked, input } = open('files');
  expect(input.multiple).toBe(true);
  expect(input.accept).toBe('');
  Object.defineProperty(input, 'files', { value: [file('a.png')] });
  input.dispatchEvent(new Event('change'));
  expect((await picked).map(({ name }) => name)).toEqual(['a.png']);
  expect(document.querySelector('input')).toBeNull();
  const second = open('files');
  second.input.dispatchEvent(new Event('cancel'));
  expect(await second.picked).toEqual([]);
});

it('names formats only for an iPhone, which then turns its photos into JPEG', () => {
  expect(open('media').input.accept).toBe('image/*,video/*');
  document.body.innerHTML = '';
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (iPhone)', maxTouchPoints: 5 });
  expect(open('media').input.accept).toContain('image/jpeg');
  expect(document.querySelector('input')!.accept).not.toContain('image/*');
});

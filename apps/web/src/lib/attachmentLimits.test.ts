import type { AttachmentLimits } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ ask: vi.fn(), offline: false }));
vi.mock('./api', () => ({ api: { attachmentLimits: fake.ask } }));
vi.mock('./syncStatus', () => ({ getSyncStatus: () => ({ offline: fake.offline }) }));

const limits = (changes: Partial<AttachmentLimits> = {}) =>
  ({
    maxBytes: 1024 * 1024,
    types: ['*/*'],
    quotaBytes: null,
    usedBytes: 0,
    ...changes,
  }) as AttachmentLimits;
const file = (name: string, size: number, type = 'image/png') => {
  const made = new File(['x'], name, { type });
  Object.defineProperty(made, 'size', { value: size });
  return made;
};

beforeEach(() => {
  vi.resetModules();
  fake.ask.mockReset();
  fake.offline = false;
});

it('refuses what the server would, with the reason', async () => {
  const { checkFiles } = await import('./attachmentLimits');
  const { accepted, refused } = checkFiles(
    [file('ok.png', 10), file('big.png', 3 * 1024 * 1024), file('empty.png', 0)],
    limits(),
  );
  expect(accepted.map(({ name }) => name)).toEqual(['ok.png']);
  expect(refused).toEqual([
    { name: 'big.png', reason: 'It is 3 MB, and this server takes files up to 1 MB.' },
    { name: 'empty.png', reason: 'It is empty.' },
  ]);
});

it('counts files against the room that is left, one after the other', async () => {
  const { checkFiles } = await import('./attachmentLimits');
  const { accepted, refused } = checkFiles(
    [file('a.png', 600), file('b.png', 600), file('c.png', 300)],
    limits({ quotaBytes: 2000, usedBytes: 1000 }),
  );
  expect(accepted.map(({ name }) => name)).toEqual(['a.png', 'c.png']);
  expect(refused[0]?.name).toBe('b.png');
});

it('asks again before it says that the workspace is full', async () => {
  const { attachmentLimits, sortFiles } = await import('./attachmentLimits');
  const full = limits({ quotaBytes: 100, usedBytes: 100 });
  fake.ask.mockResolvedValue(full);
  await attachmentLimits('w');
  expect((await sortFiles('w', [file('a.png', 10)])).refused).toHaveLength(1);
  // A file was removed since.
  fake.ask.mockResolvedValue(limits({ quotaBytes: 100, usedBytes: 0 }));
  expect((await sortFiles('w', [file('a.png', 10)])).accepted).toHaveLength(1);
});

it('leaves the room in the workspace to the server while offline', async () => {
  const { attachmentLimits, sortFiles } = await import('./attachmentLimits');
  fake.ask.mockResolvedValue(limits({ quotaBytes: 100, usedBytes: 100 }));
  await attachmentLimits('w');
  fake.offline = true;
  expect((await sortFiles('w', [file('a.png', 10)])).accepted).toHaveLength(1);
});

it('lets the server decide when it says nothing', async () => {
  const { attachmentLimits, checkFiles } = await import('./attachmentLimits');
  fake.ask.mockRejectedValue(new Error('No answer'));
  expect(await attachmentLimits('w')).toBeNull();
  expect(checkFiles([file('big.png', 9e9)], null).accepted).toHaveLength(1);
});

it('asks once for several files, and offline goes by the last answer', async () => {
  const { attachmentLimits } = await import('./attachmentLimits');
  fake.ask.mockResolvedValue(limits());
  await Promise.all([attachmentLimits('w'), attachmentLimits('w')]);
  expect(fake.ask).toHaveBeenCalledTimes(1);
  vi.useFakeTimers({ now: Date.now() + 120_000 });
  fake.offline = true;
  expect(await attachmentLimits('w')).toEqual(limits());
  expect(await attachmentLimits('other')).toBeNull();
  expect(fake.ask).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});

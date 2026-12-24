import { expect, it } from 'vitest';
import { rebaseWrite } from './rebaseWrite';

const update = (key: string, original: object, changes: object) => ({
  type: 'update' as const,
  globalKey: key,
  original,
  modified: { ...original, ...changes },
  changes,
});
const task = { title: 'Bake', priority: 3, descriptionVersion: null };
const originals = (writes: { original: object }[]) => writes.map(({ original }) => original);

it('replaces what the older writes leave, in each field they share', () => {
  const older = [
    update('a', task, { title: 'First', descriptionVersion: 'v1' }),
    update('a', { ...task, title: 'First' }, { title: 'Second' }),
    update('b', task, { priority: 1 }),
  ];
  const write = [update('a', task, { title: 'Newer', priority: 2, descriptionVersion: 'v2' })];
  expect(originals(rebaseWrite(write, older, new Set()))).toEqual([
    { title: 'Second', priority: 3, descriptionVersion: 'v1' },
  ]);
});

it('leaves a write alone that replaces what this page wrote', () => {
  const older = [update('a', task, { title: 'First' })];
  const rebased = new Set<string>();
  const next = (before: string, title: string) =>
    originals(rebaseWrite([update('a', { ...task, title: before }, { title })], older, rebased))[0];
  expect(next('Bake', 'Other')).toMatchObject({ title: 'First' });
  expect(next('Other', 'Bake')).toMatchObject({ title: 'Other' });
  // The same text as before the older write, but it came after it.
  expect(next('Bake', 'Newest')).toMatchObject({ title: 'Bake' });
});

it('leaves a write alone that already saw the older one, or a change from elsewhere', () => {
  const older = [update('a', task, { title: 'First' })];
  const write = [update('a', { ...task, title: 'Theirs' }, { title: 'Mine' })];
  expect(originals(rebaseWrite(write, older, new Set()))).toEqual([{ ...task, title: 'Theirs' }]);
});

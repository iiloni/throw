import { describe, expect, it } from 'vitest';
import { rebaseWrite } from './rebaseWrite';

const update = (key: string, original: object, changes: object) => ({
  type: 'update' as const,
  globalKey: key,
  original,
  modified: { ...original, ...changes },
  changes,
});
const task = { title: 'Bake', priority: 3, descriptionVersion: null };
type Update = ReturnType<typeof update>;
/** The write as it is stored, after the older ones. */
const onTop = (older: Update[], write: Update, changed = new Set<string>()) => {
  rebaseWrite([write], older, changed);
  return write;
};

it('replaces what the older writes leave, in each field they share', () => {
  const older = [
    update('a', task, { title: 'First', descriptionVersion: 'v1' }),
    update('a', { ...task, title: 'First' }, { title: 'Second' }),
    update('b', task, { priority: 1 }),
  ];
  const write = update('a', task, { title: 'Newer', priority: 2, descriptionVersion: 'v2' });
  expect(onTop(older, write).original).toEqual({
    title: 'Second',
    priority: 3,
    descriptionVersion: 'v1',
  });
});

it('leaves a write alone that replaces what this page wrote', () => {
  const older = [update('a', task, { title: 'First' })];
  const rebased = new Set<string>();
  const next = (before: string, title: string) =>
    onTop(older, update('a', { ...task, title: before }, { title }), rebased).original;
  expect(next('Bake', 'Other')).toMatchObject({ title: 'First' });
  expect(next('Other', 'Bake')).toMatchObject({ title: 'Other' });
  // The same text as before the older write, but it came after it.
  expect(next('Bake', 'Newest')).toMatchObject({ title: 'Bake' });
});

it('leaves a write alone that already saw the older one, or a change from elsewhere', () => {
  const older = [update('a', task, { title: 'First' })];
  const write = update('a', { ...task, title: 'Theirs' }, { title: 'Mine' });
  expect(onTop(older, write).original).toEqual({ ...task, title: 'Theirs' });
});

it('keeps what the older writes changed and it did not', () => {
  const older = [
    update('a', task, { title: 'First' }),
    update('a', { ...task, title: 'First' }, { title: 'Second', descriptionVersion: 'v1' }),
  ];
  const changed = new Set<string>();
  const first = onTop(older, update('a', task, { title: 'Newer' }), changed);
  expect(first.modified).toEqual({ title: 'Newer', priority: 3, descriptionVersion: 'v1' });
  // The page's next one, from what it showed: its own title is newer than theirs.
  const next = onTop(older, update('a', { ...task, title: 'Newer' }, { priority: 1 }), changed);
  expect(next.modified).toEqual({ title: 'Newer', priority: 1, descriptionVersion: 'v1' });
  expect(next.changes).toEqual({ priority: 1 });
});

describe('a task', () => {
  const open = { statusId: 'todo', priority: 3, parentId: null, position: 'a0', closedAt: null };
  const done = { statusId: 'done', position: 'b0', closedAt: 'Monday' };

  it('is not closed by an older write once a newer one sets its status', () => {
    const write = onTop([update('a', open, done)], update('a', open, { statusId: 'doing' }));
    expect(write.modified).toEqual({ ...open, statusId: 'doing', position: 'b0' });
    expect(write.original).toMatchObject({ statusId: 'done' });
  });

  it('drops a position from a column that an older write moved it out of', () => {
    const older = [update('a', open, done)];
    const write = onTop(older, update('a', open, { position: 'a5', title: 'Newer' }));
    expect(write.changes).toEqual({ title: 'Newer' });
    expect(write.modified).toEqual({ ...open, ...done, title: 'Newer' });
  });

  it('keeps a position for the column that it names itself', () => {
    const older = [update('a', open, done)];
    const write = onTop(older, update('a', open, { statusId: 'doing', position: 'c0' }));
    expect(write.changes).toEqual({ statusId: 'doing', position: 'c0' });
  });
});

describe('a reminder', () => {
  const at = (startsAt: string) => ({ startsAt, nextAt: startsAt });
  const reminder = { ...at('08:00'), timeZone: null, recurrence: null, snoozedUntil: null };

  it('is snoozed with the schedule an older write gave it', () => {
    const older = [update('a', reminder, { ...at('09:00'), recurrence: 'daily' })];
    const write = onTop(older, update('a', reminder, { snoozedUntil: 'tomorrow' }));
    expect(write.modified).toEqual({
      ...reminder,
      ...at('09:00'),
      recurrence: 'daily',
      snoozedUntil: 'tomorrow',
    });
  });

  it('keeps a newer schedule as it was set', () => {
    const older = [update('a', reminder, { ...at('09:00'), recurrence: 'daily' })];
    older.push(update('a', older[0]!.modified as typeof reminder, { snoozedUntil: 'tomorrow' }));
    const write = onTop(older, update('a', reminder, at('10:00')));
    expect(write.modified).toEqual({ ...reminder, ...at('10:00') });
  });
});

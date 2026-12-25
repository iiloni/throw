import { describe, expect, it } from 'vitest';
import { dropRefused, rebaseWrite, refusedColumns } from './rebaseWrite';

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

  it('leaves a dropped position out of the ones after it too', () => {
    const older = [update('a', open, { priority: 1 })];
    const changed = new Set<string>();
    const first = update('a', open, { position: 'a5' });
    const next = update('a', first.modified, { title: 'Newer' });
    onTop(older, first, changed);
    expect(onTop(older, next, changed).modified).toEqual({ ...open, priority: 1, title: 'Newer' });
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

describe('what the server refused of a write', () => {
  const open = { ...task, statusId: 'todo', parentId: null, position: 'a0', closedAt: null };
  type Row = typeof open;
  const change = (original: Row, changes: Partial<Row>) => update('a', original, changes);
  const next = (write: Update, changes: Partial<Row>) => change(write.modified as Row, changes);

  it('leaves the later ones, up to one that changed the field itself', () => {
    const refused = change(open, { title: 'Refused' });
    const second = next(refused, { priority: 1 });
    const third = next(second, { title: 'Mine' });
    const fourth = next(third, { priority: 2 });
    expect(dropRefused(refused, [second, third, fourth], undefined)).toEqual([second, third]);
    expect(second.modified).toEqual({ ...open, priority: 1 });
    // It replaces what the refused one would have, as if that was never made.
    expect(third.original).toMatchObject({ title: 'Bake' });
    expect(third.modified).toEqual({ ...open, priority: 1, title: 'Mine' });
    expect(fourth.modified).toEqual({ ...open, priority: 2, title: 'Mine' });
  });

  it('shows what another device made of the field, but still replaces what this one saw', () => {
    const refused = change(open, { title: 'Refused', priority: 1 });
    const later = next(refused, { title: 'Mine' });
    dropRefused(refused, [later], { ...open, title: 'Theirs', priority: 5 });
    expect(later.modified).toEqual({ ...open, title: 'Mine', priority: 5 });
    expect(later.original).toMatchObject({ title: 'Bake', priority: 5 });
  });

  it('leaves later changes of a task to the same field refused too', () => {
    const refused = change(open, { title: 'Refused', priority: 1 });
    const later = next(refused, { title: 'Mine' });
    dropRefused(refused, [later], { ...open, title: 'Theirs' }, refusedColumns(['title']));
    expect(later.original).toMatchObject({ title: 'Refused', priority: 1 });
    expect(later.modified).toMatchObject({ title: 'Mine', priority: 1 });
  });

  it('includes a place in the column that the task did not reach', () => {
    const refused = change(open, { statusId: 'done', closedAt: null, position: 'b0' });
    const later = next(refused, { position: 'b5', title: 'Mine' });
    dropRefused(refused, [later], undefined, refusedColumns(['statusId']));
    expect(later.changes).toEqual({ title: 'Mine' });
    expect(later.modified).toEqual({ ...open, title: 'Mine' });
  });

  it('leaves a place dropped with it out of the ones after that', () => {
    const refused = change(open, { priority: 1 });
    const second = next(refused, { position: 'a5' });
    const third = next(second, { title: 'Mine' });
    dropRefused(refused, [second, third], undefined);
    expect(second.changes).toEqual({});
    expect(third.modified).toEqual({ ...open, title: 'Mine' });
  });
});

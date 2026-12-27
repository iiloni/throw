import { describe, expect, it } from 'vitest';
import { type Change, planDiscard } from './discardPlan';

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

const keyOf = (collection: string, row: Row) =>
  String(
    collection === 'task-tags'
      ? `${row.taskId}/${row.tagId}`
      : collection === 'reminders' || collection === 'comment-reads'
        ? row.taskId
        : row.id,
  );
const base = { workspaceId: 'w', projectId: 'p' };
const task = (id: string, fields: Row = {}): Row => ({
  id,
  ...base,
  title: id,
  statusId: 'backlog',
  priority: 3,
  parentId: null,
  primaryTagId: null,
  position: 'a0',
  closedAt: null,
  deletedAt: null,
  ...fields,
});
const tag = (id: string, fields: Row = {}): Row => ({
  id,
  ...base,
  name: id,
  parentId: null,
  color: null,
  icon: null,
  position: 'a0',
  ...fields,
});
const status = (id: string, fields: Row = {}): Row => ({
  id,
  ...base,
  name: id,
  category: 'backlog',
  isDefault: false,
  ...fields,
});
const project = (id: string, fields: Row = {}): Row => ({
  id,
  workspaceId: 'w',
  key: id.toUpperCase(),
  deletedAt: null,
  ...fields,
});
const relation = (id: string, sourceTaskId: string, targetTaskId: string): Row => ({
  id,
  sourceTaskId,
  targetTaskId,
  kind: 'blocks',
});

/** What the server has, unless a test says otherwise. */
const known = (): Tables => ({
  workspaces: [{ id: 'w' }],
  projects: [project('p')],
  statuses: [
    // Each category has a default.
    status('doing', { category: 'active', isDefault: true }),
    status('backlog', { isDefault: true }),
  ],
  tasks: [task('t'), task('u')],
  tags: [],
});

/** Makes changes one after another on top of what the device shows, as a page does. */
function page(server: Tables = known()) {
  const rows = new Map<string, Map<string, Row>>();
  const of = (collection: string) => {
    if (!rows.has(collection)) rows.set(collection, new Map());
    return rows.get(collection)!;
  };
  for (const [collection, list] of Object.entries(server))
    for (const row of list) of(collection).set(keyOf(collection, row), row);
  const change = (
    type: Change['type'],
    collection: string,
    key: string,
    original: Row,
    changes: Row,
  ): Change => ({
    type,
    key,
    globalKey: `KEY::${collection}/${key}`,
    collection: { id: collection },
    original,
    modified: { ...original, ...changes },
    changes,
    optimistic: true,
  });
  return {
    server: new Map([...rows].map(([collection, list]) => [collection, new Map(list)])),
    add(collection: string, row: Row) {
      const key = keyOf(collection, row);
      of(collection).set(key, row);
      return change('insert', collection, key, {}, row);
    },
    edit(collection: string, key: string, changes: Row) {
      const made = change('update', collection, key, of(collection).get(key) ?? {}, changes);
      of(collection).set(key, made.modified as Row);
      return made;
    },
    remove(collection: string, key: string) {
      const made = change('delete', collection, key, of(collection).get(key) ?? {}, {});
      of(collection).delete(key);
      return made;
    },
  };
}

function plan(
  { server }: ReturnType<typeof page>,
  discarded: Change | Change[],
  later: (Change | Change[])[],
  carriedBy: (change: Change, write: readonly Change[]) => Change | undefined = () => undefined,
) {
  return planDiscard({
    discarded: [discarded].flat(),
    later: later.map((write) => [write].flat()),
    rows: (collection) => server.get(collection) ?? new Map(),
    carriedBy,
  });
}

describe('a discarded new row takes along what cannot be without it', () => {
  it.each<[string, Row, (make: ReturnType<typeof page>) => Change[]]>([
    [
      'workspaces',
      { id: 'n' },
      (make) => [
        make.edit('workspaces', 'n', { name: 'Bakery' }),
        make.add('projects', project('q', { workspaceId: 'n' })),
        make.add('tasks', task('v', { projectId: 'q' })),
        make.add('comments', { id: 'c', taskId: 'v', replyToId: null }),
        make.add('comment-reactions', { id: 'r', commentId: 'c' }),
      ],
    ],
    [
      'projects',
      project('n'),
      (make) => [
        make.add('statuses', status('s', { projectId: 'n' })),
        make.add('tags', tag('g', { projectId: 'n' })),
        make.add('tasks', task('v', { projectId: 'n' })),
        make.edit('projects', 'n', { deletedAt: 'now' }),
        make.remove('projects', 'n'),
      ],
    ],
    [
      'tasks',
      task('n'),
      (make) => [
        make.add('tasks', task('sub', { parentId: 'n' })),
        make.add('task-relations', relation('r', 't', 'n')),
        make.add('task-tags', { taskId: 'n', tagId: 'g' }),
        make.add('reminders', { taskId: 'n', startsAt: 'now' }),
        make.add('comment-reads', { taskId: 'n', readAt: 'now' }),
        make.add('comments', { id: 'c', taskId: 'n', replyToId: null }),
        make.remove('comments', 'c'),
      ],
    ],
    [
      'tags',
      tag('n'),
      (make) => [
        make.add('tags', tag('child', { parentId: 'n' })),
        make.add('task-tags', { taskId: 't', tagId: 'child' }),
        make.edit('tags', 'n', { name: 'Other' }),
        make.edit('tasks', 't', { primaryTagId: 'n' }),
      ],
    ],
    [
      'comments',
      { id: 'n', taskId: 't', replyToId: null },
      (make) => [
        make.edit('comments', 'n', { body: 'x' }),
        make.add('comment-reactions', { id: 'r', commentId: 'n' }),
      ],
    ],
  ])('%s', (collection, row, changes) => {
    const make = page({ ...known(), tags: [tag('g')] });
    const discarded = make.add(collection, row);
    const later = changes(make);
    const other = make.edit('tasks', 'u', { title: 'Kept' });
    const { dropped, outcomes, corrected } = plan(make, discarded, [...later, other]);
    expect(outcomes).toEqual([...later.map(() => 'gone'), 'kept']);
    expect([...dropped]).toEqual(later);
    expect(corrected.size).toBe(0);
  });
});

describe('what can be without a discarded new row stays without it', () => {
  it('a new task gets the default status and no tag', () => {
    const make = page();
    const discarded = [
      make.add('statuses', status('new', { category: 'done' })),
      make.add('tags', tag('hot')),
    ];
    const added = make.add(
      'tasks',
      task('n', { statusId: 'new', closedAt: 'now', primaryTagId: 'hot' }),
    );
    const retitled = make.edit('tasks', 'n', { title: 'Renamed' });
    const { corrected, outcomes } = plan(make, discarded, [added, retitled]);
    expect(outcomes).toEqual(['less', 'kept']);
    const left = { statusId: 'backlog', closedAt: null, primaryTagId: null };
    expect(corrected.get(added)?.modified).toMatchObject(left);
    expect(corrected.get(retitled)).toMatchObject({
      original: { ...left, title: 'n' },
      modified: { ...left, title: 'Renamed' },
      changes: { title: 'Renamed' },
    });
  });

  it('a task keeps its own status, and what else was changed with it', () => {
    const make = page();
    const discarded = make.add('statuses', status('new'));
    const moved = make.edit('tasks', 't', {
      statusId: 'new',
      closedAt: null,
      position: 'b0',
      title: 'Both',
    });
    const again = make.edit('tasks', 't', { statusId: 'doing' });
    const only = make.edit('tasks', 'u', { statusId: 'new', position: 'b1' });
    const { corrected, outcomes } = plan(make, discarded, [moved, again, only]);
    expect(outcomes).toEqual(['less', 'kept', 'gone']);
    expect(corrected.get(moved)).toMatchObject({
      changes: { title: 'Both' },
      modified: { statusId: 'backlog', position: 'a0', title: 'Both' },
    });
    // The server compares what an edit replaces with what it has.
    expect(corrected.get(again)).toMatchObject({
      original: { statusId: 'backlog', position: 'a0' },
      modified: { statusId: 'doing' },
      changes: { statusId: 'doing' },
    });
  });

  it('a task stays where it was, and a tag keeps its look', () => {
    const make = page({ ...known(), tags: [tag('g', { color: 'red' })] });
    const discarded = [make.add('tasks', task('n')), make.add('tags', tag('m'))];
    const nested = make.edit('tasks', 't', { parentId: 'n', position: 'b0', priority: 1 });
    const under = make.edit('tags', 'g', { parentId: 'm', color: null, position: 'b0', name: 'G' });
    const { corrected } = plan(make, discarded, [nested, under]);
    expect(corrected.get(nested)).toMatchObject({
      changes: { priority: 1 },
      modified: { parentId: null, position: 'a0' },
    });
    expect(corrected.get(under)?.changes).toEqual({ name: 'G' });
    expect(corrected.get(under)?.modified).toMatchObject({ color: 'red', parentId: null });
  });

  it('a reply is a comment of its own', () => {
    const make = page();
    const discarded = make.add('comments', { id: 'c', taskId: 't', replyToId: null });
    const reply = make.add('comments', { id: 'r', taskId: 't', replyToId: 'c' });
    const { corrected, outcomes } = plan(make, discarded, [reply]);
    expect(outcomes).toEqual(['less']);
    expect(corrected.get(reply)?.modified).toMatchObject({ replyToId: null });
  });

  it('a new task loses one of its tags, and a request the tags that go with it', () => {
    const make = page({ ...known(), tags: [tag('g')] });
    const discarded = make.add('tags', tag('new'));
    const added = make.add('tasks', task('n'));
    const [kept, lost] = ['g', 'new'].map((tagId) => make.add('task-tags', { taskId: 'n', tagId }));
    const { dropped, outcomes } = plan(
      make,
      discarded,
      [[added, kept!, lost!]],
      ({ collection }) => (collection.id === 'task-tags' ? added : undefined),
    );
    expect(outcomes).toEqual(['less']);
    expect([...dropped]).toEqual([lost]);
  });

  it('a reminder that is set again stays, and a snooze or removal goes', () => {
    const make = page();
    const discarded = make.add('reminders', { taskId: 't', startsAt: '1', snoozedUntil: null });
    const snoozed = make.edit('reminders', 't', { snoozedUntil: '2' });
    const set = make.edit('reminders', 't', { startsAt: '3', snoozedUntil: null });
    const removed = make.remove('reminders', 't');
    expect(plan(make, discarded, [snoozed, set, removed]).outcomes).toEqual([
      'gone',
      'kept',
      'kept',
    ]);
    expect(plan(make, discarded, [snoozed, removed]).outcomes).toEqual(['gone', 'gone']);
  });
});

describe('a discarded edit or deletion', () => {
  it('leaves a later edit on top of what the server has', () => {
    const make = page();
    const discarded = make.edit('tasks', 't', { title: 'First', priority: 1 });
    const same = make.edit('tasks', 't', { title: 'Second' });
    const other = make.edit('tasks', 't', { size: 2 });
    const { corrected, outcomes, dropped } = plan(make, discarded, [same, other]);
    expect(outcomes).toEqual(['kept', 'kept']);
    expect(dropped.size).toBe(0);
    expect(corrected.get(same)).toMatchObject({
      original: { title: 't', priority: 3 },
      modified: { title: 'Second', priority: 3 },
      changes: { title: 'Second' },
    });
    expect(corrected.get(other)).toMatchObject({ modified: { title: 'Second', priority: 3 } });
  });

  it('drops only the place in a column that the task never reached', () => {
    const make = page();
    const discarded = make.edit('tasks', 't', { statusId: 'doing', position: 'b0' });
    const placed = make.edit('tasks', 't', { position: 'c0' });
    const { outcomes } = plan(make, discarded, [placed]);
    expect(outcomes).toEqual(['gone']);
  });

  it('keeps a status that a task is still in, or that is still the default', () => {
    const statuses = [status('backlog', { isDefault: true }), status('doing')];
    const make = page({ ...known(), statuses, tasks: [task('t', { statusId: 'doing' })] });
    const discarded = make.edit('tasks', 't', { statusId: 'backlog' });
    const removed = make.remove('statuses', 'doing');
    expect(plan(make, discarded, [removed]).outcomes).toEqual(['gone']);

    const swap = page({ ...known(), statuses, tasks: [] });
    const swapped = [
      swap.edit('statuses', 'doing', { isDefault: true }),
      swap.edit('statuses', 'backlog', { isDefault: false }),
    ];
    expect(plan(swap, swapped, [swap.remove('statuses', 'backlog')]).outcomes).toEqual(['gone']);
  });

  it('deletes nothing for good that is not in the trash then, by itself or with another', () => {
    const make = page({ ...known(), tasks: [task('t'), task('sub', { parentId: 't' })] });
    const trashed = make.edit('tasks', 't', { deletedAt: 'now' });
    const purged = make.remove('tasks', 't');
    expect(plan(make, trashed, [purged]).outcomes).toEqual(['gone']);

    const out = page({ ...known(), tasks: [task('t'), task('sub', { parentId: 't' })] });
    const taken = out.edit('tasks', 'sub', { parentId: null, position: 'b0' });
    const later = [out.edit('tasks', 't', { deletedAt: 'now' }), out.remove('tasks', 't')];
    expect(plan(out, taken, later).outcomes).toEqual(['kept', 'gone']);

    const board = page();
    const gone = board.edit('projects', 'p', { deletedAt: 'now' });
    expect(plan(board, gone, [board.remove('projects', 'p')]).outcomes).toEqual(['gone']);
  });

  it('does not delete a tag that was taken out of the deleted one', () => {
    const make = page({ ...known(), tags: [tag('g'), tag('child', { parentId: 'g' })] });
    const discarded = make.edit('tags', 'child', { parentId: null });
    expect(plan(make, discarded, [make.remove('tags', 'g')]).outcomes).toEqual(['gone']);
  });

  it('frees no color, key or direction that was still taken', () => {
    const make = page({
      ...known(),
      projects: [project('p'), project('q')],
      tags: [tag('g', { color: 'red' })],
      'task-relations': [relation('r', 't', 'u')],
    });
    const discarded = [
      make.edit('tags', 'g', { color: 'blue' }),
      make.edit('projects', 'p', { key: 'NEW' }),
      make.remove('task-relations', 'r'),
    ];
    const colored = make.add('tags', tag('h', { color: 'red' }));
    const keyed = make.edit('projects', 'q', { key: 'P', name: 'Q' });
    const reversed = make.add('task-relations', relation('s', 'u', 't'));
    const { outcomes, corrected } = plan(make, discarded, [colored, keyed, reversed]);
    expect(outcomes).toEqual(['less', 'less', 'gone']);
    expect(corrected.get(colored)?.modified).toMatchObject({ color: null, name: 'h' });
    expect(corrected.get(keyed)?.changes).toEqual({ name: 'Q' });
  });

  it('does not take a deleted tag off a task that never got it', () => {
    const make = page({
      ...known(),
      tags: [tag('g'), tag('o')],
      tasks: [task('t', { primaryTagId: 'o' })],
    });
    const discarded = make.edit('tasks', 't', { primaryTagId: 'g' });
    const cleared = make.edit('tasks', 't', { primaryTagId: null });
    const removed = make.remove('tags', 'g');
    const { dropped, outcomes } = plan(
      make,
      discarded,
      [[cleared, removed]],
      ({ collection, original }) =>
        collection.id === 'tasks' && (original as Row).primaryTagId === 'g' ? removed : undefined,
    );
    expect([...dropped]).toEqual([cleared]);
    expect(outcomes).toEqual(['kept']);
  });

  /** As `carriedBy` in `collections.ts` has it for the tags that go with a deleted one. */
  const withTag = (change: Change, write: readonly Change[]) => {
    const { parentId, tagId } = change.original as Row;
    const tagKey = change.collection.id === 'task-tags' ? tagId : parentId;
    return write.find(
      ({ collection, key, type }) =>
        collection.id === 'tags' && type === 'delete' && key === tagKey,
    );
  };

  it('deletes nothing of a tag that was moved under the deleted one', () => {
    const make = page({
      ...known(),
      tags: [tag('p'), tag('child'), tag('grandchild', { parentId: 'child' })],
      'task-tags': [{ taskId: 't', tagId: 'child' }],
    });
    const discarded = make.edit('tags', 'child', { parentId: 'p' });
    const branch = [
      make.remove('tags', 'p'),
      make.remove('task-tags', 't/child'),
      make.remove('tags', 'grandchild'),
      make.remove('tags', 'child'),
    ];
    const again = make.add('task-tags', { taskId: 'u', tagId: 'child' });
    const { dropped, outcomes } = plan(make, discarded, [branch, again], withTag);
    expect([...dropped]).toEqual(branch.slice(1));
    // The child is still there for what comes after.
    expect(outcomes).toEqual(['kept', 'kept']);
  });

  it('does not call the missing rows of a deletion a loss', () => {
    const make = page({ ...known(), tasks: [task('t', { deletedAt: 'now' })] });
    const discarded = make.add('tasks', task('sub', { parentId: 't' }));
    const [parent, sub] = [make.remove('tasks', 't'), make.remove('tasks', 'sub')];
    const { outcomes, dropped } = plan(make, discarded, [[parent, sub]], ({ key }) =>
      key === 'sub' ? parent : undefined,
    );
    expect(outcomes).toEqual(['kept']);
    expect([...dropped]).toEqual([sub]);
  });

  it('does not hide what another device changed from the server', () => {
    // Its own title came in while this device had two edits of the older one.
    const make = page({ ...known(), tasks: [task('t', { title: 'Theirs', size: 1 })] });
    const [first, second, third] = ['B', 'D', 'E'].map((title) => {
      const edit = make.edit('tasks', 't', { title });
      if (title === 'B') edit.original = { ...(edit.original as Row), title: 'A' };
      return edit;
    });
    const { corrected, outcomes } = plan(make, first!, [second!, third!]);
    expect(outcomes).toEqual(['kept', 'kept']);
    expect(corrected.get(second!)).toMatchObject({
      original: { title: 'A' },
      modified: { title: 'D' },
    });
    // It replaces the one before it, which stays.
    expect(corrected.has(third!)).toBe(false);
  });

  it('does not move a tag under another with the look it has again', () => {
    const make = page({ ...known(), tags: [tag('g', { color: 'red' }), tag('m')] });
    const discarded = make.edit('tags', 'g', { color: null });
    const moved = make.edit('tags', 'g', { parentId: 'm', position: 'b0' });
    const named = make.edit('tags', 'g', { name: 'G' });
    const { corrected, outcomes } = plan(make, discarded, [moved, named]);
    expect(outcomes).toEqual(['gone', 'kept']);
    expect(corrected.get(named)?.modified).toMatchObject({ color: 'red', parentId: null });
  });

  it('brings back a row that later changes are made to', () => {
    const make = page();
    const { server } = make;
    const row = server.get('tasks')!.get('t')!;
    const discarded = make.remove('tasks', 't');
    // Made on another page, which did not know.
    const edited = {
      ...make.edit('tasks', 'u', { title: 'Late' }),
      key: 't',
      globalKey: discarded.globalKey,
      original: row,
      modified: { ...row, title: 'Late' },
      optimistic: false,
    };
    const { corrected } = plan(make, discarded, [edited]);
    expect(corrected.get(edited)?.optimistic).toBe(true);
  });
});

it('leaves alone what the server would refuse either way, or what this device does not know', () => {
  const make = page();
  const discarded = make.add('tasks', task('n'));
  const later = [
    make.add('comments', { id: 'c', taskId: 'unknown', replyToId: null }),
    make.edit('tasks', 'elsewhere', { title: 'x' }),
    make.edit('tasks', 't', { primaryTagId: 'unknown' }),
  ];
  const { dropped, corrected, outcomes } = plan(make, discarded, later);
  expect(outcomes).toEqual(['kept', 'kept', 'kept']);
  expect(dropped.size + corrected.size).toBe(0);
});

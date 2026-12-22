import { beforeEach, describe, expect, it } from 'vitest';
import { alignedWrites } from './boundary';
import { EMPTY_FILTER, facetCounts } from './filter';
import {
  alignedBoard,
  type BoardData,
  type Category,
  isAligned,
  laneOf,
  ownStatusId,
  type Project,
  resolveSend,
  type Status,
  shownMembers,
  statusColumn,
  statusKey,
  statusLane,
  subtasksAlone,
  type Task,
  targetLane,
  workspaceLanes,
} from './model';
import {
  board,
  clearFilters,
  closeSearch,
  countIn,
  current,
  foldingColumnOf,
  initialBoard,
  listTasks,
  promotionPlace,
  receiveBoard,
  sendTasks,
  setFilter,
  shownTasks,
  toggleProjectFilter,
} from './state';

const status = (
  project: string,
  name: string,
  category: Category,
  isDefault = false,
): Status & { id: string } => ({
  id: `${project}-${name.trim().toLowerCase().replace(/\s+/g, '-')}`,
  name,
  category,
  isDefault,
});

/** The orchestrator playbook's lanes. */
const playbook = (id: string) => [
  status(id, 'Ideas', 'backlog', true),
  status(id, 'Next', 'active', true),
  status(id, 'Implementation', 'active'),
  status(id, 'Review', 'active'),
  status(id, 'Merging', 'active'),
  status(id, 'Done', 'done', true),
  status(id, 'Cancelled', 'cancelled', true),
];

function project(id: string, statuses: Status[]): Project {
  return {
    id,
    key: id.toUpperCase(),
    name: id,
    color: 'blue',
    icon: null,
    statuses,
    tags: [],
    priorityNames: [],
  };
}

function task(id: string, projectId: string, statusId: string, extra: Partial<Task> = {}): Task {
  return {
    id,
    number: 1,
    title: id,
    statusId,
    priority: 3,
    size: null,
    position: 'a0',
    primaryTagId: null,
    secondaryTagIds: [],
    parentId: null,
    closedAt: null,
    projectId,
    ...extra,
  };
}

const thr = project('thr', playbook('thr'));
const cat = project('cat', [
  ...playbook('cat').slice(0, 4),
  // Spelled differently, still the same lane.
  status('cat', '  merging ', 'active'),
  status('cat', 'QA', 'active'),
  ...playbook('cat').slice(5),
]);
const dia = project('dia', [
  status('dia', 'Backlog', 'backlog', true),
  status('dia', 'Doing', 'active', true),
  status('dia', 'Done', 'done', true),
  status('dia', 'Cancelled', 'cancelled', true),
]);

function workspace(members: Project[]): Project {
  return {
    id: 'workspace:w',
    key: null,
    name: 'All projects',
    color: 'gray',
    icon: null,
    statuses: members.flatMap((member) => member.statuses),
    tags: [],
    priorityNames: [],
    members,
  };
}

const names = (lanes: { name: string }[]) => lanes.map((lane) => lane.name);

describe('mirrored lanes', () => {
  it('matches statuses by name within a category, ignoring case and spacing', () => {
    expect(statusKey('  In   Review ')).toBe('in review');
    expect(laneOf({ name: 'In Review', category: 'active' })).toBe('lane:active:in%20review');
    expect(laneOf({ name: 'Done', category: 'done' })).not.toBe(
      laneOf({ name: 'Done', category: 'active' }),
    );
    expect(targetLane('lane:active:in%20review')).toEqual({
      category: 'active',
      key: 'in%20review',
    });
    expect(targetLane('category:active')).toBeNull();
    expect(targetLane('lane:nowhere:x')).toBeNull();
  });

  it('shows one board for projects that share a workflow', () => {
    const board = workspace([thr, project('bou', playbook('bou'))]);
    const lanes = workspaceLanes(board);
    expect(names(lanes)).toEqual([
      'Ideas',
      'Next',
      'Implementation',
      'Review',
      'Merging',
      'Done',
      'Cancelled',
    ]);
    expect(lanes.find((lane) => lane.name === 'Review')).toMatchObject({
      statusIds: ['thr-review', 'bou-review'],
      projectIds: ['thr', 'bou'],
    });
  });

  it('mirrors a category whose statuses match however they are spelled or ordered', () => {
    const bou = project('bou', [
      ...playbook('bou').slice(0, 2),
      // Review before Implementation, and spelled its own way.
      status('bou', ' review ', 'active'),
      status('bou', 'IMPLEMENTATION', 'active'),
      ...playbook('bou').slice(4),
    ]);
    const lanes = workspaceLanes(workspace([thr, bou]));
    // The first project's order stands.
    expect(names(lanes)).toEqual([
      'Ideas',
      'Next',
      'Implementation',
      'Review',
      'Merging',
      'Done',
      'Cancelled',
    ]);
    expect(lanes.find((lane) => lane.name === 'Review')?.statusIds).toEqual([
      'thr-review',
      'bou-review',
    ]);
  });

  it('shows a whole category as one column where the projects’ statuses there differ', () => {
    const lanes = workspaceLanes(workspace([thr, cat, dia]));
    expect(lanes.map((lane) => lane.id)).toEqual([
      'category:backlog',
      'category:active',
      'lane:done:done',
      'lane:cancelled:cancelled',
    ]);
    expect(names(lanes)).toEqual(['Backlog', 'Active', 'Done', 'Cancelled']);
    expect(lanes[1]).toMatchObject({
      category: 'active',
      projectIds: ['thr', 'cat', 'dia'],
      statusIds: [
        'thr-next',
        'thr-implementation',
        'thr-review',
        'thr-merging',
        'cat-next',
        'cat-implementation',
        'cat-review',
        'cat-merging',
        'cat-qa',
        'dia-doing',
      ],
    });
    // One extra status is enough to differ; the categories that match stay mirrored.
    expect(names(workspaceLanes(workspace([thr, cat])))).toEqual([
      'Ideas',
      'Active',
      'Done',
      'Cancelled',
    ]);
  });

  it('leaves out a project with no statuses in a category when comparing it', () => {
    const plain = project('pla', playbook('pla').slice(0, 6));
    expect(names(workspaceLanes(workspace([thr, plain])))).toContain('Cancelled');
    expect(
      workspaceLanes(workspace([thr, plain])).find((lane) => lane.category === 'cancelled'),
    ).toMatchObject({ id: 'lane:cancelled:cancelled', projectIds: ['thr'] });
  });

  it('places each status in its column for the projects shown', () => {
    const board = workspace([thr, cat, dia]);
    expect(statusColumn(board, [], 'dia-doing')).toBe('category:active');
    expect(statusColumn(board, ['dia'], 'dia-doing')).toBe('lane:active:doing');
    expect(statusColumn(board, [], 'cat-done')).toBe('lane:done:done');
    // A project the scope leaves out keeps its own lane.
    expect(statusColumn(board, ['thr'], 'cat-qa')).toBe('lane:active:qa');
  });

  it('sends each card to its own project’s status of the lane, or its default in the category', () => {
    const board = workspace([thr, cat, dia]);
    const tasks = [
      task('a', 'thr', 'thr-next'),
      task('b', 'cat', 'cat-implementation'),
      task('c', 'dia', 'dia-backlog'),
      task('d', 'dia', 'dia-doing'),
      task('e', 'thr', 'thr-review'),
    ];
    const lane = laneOf({ name: 'Review', category: 'active' });
    expect(resolveSend(board, tasks, ['a', 'b', 'c', 'd', 'e'], lane)).toEqual([
      { statusId: 'thr-review', taskIds: ['a'] },
      { statusId: 'cat-review', taskIds: ['b'] },
      // Dia has no Review: a backlog card goes to its default active status, and one already
      // active stays where it is; one already in the lane is not moved.
      { statusId: 'dia-doing', taskIds: ['c'] },
    ]);
    // A lane named only one way still finds a project's own spelling.
    expect(
      resolveSend(board, tasks, ['b'], laneOf({ name: 'Merging', category: 'active' })),
    ).toEqual([{ statusId: 'cat-merging', taskIds: ['b'] }]);
    // A whole category takes each card to its project's default there, unless it is in it.
    expect(resolveSend(board, tasks, ['a', 'b', 'c'], 'category:active')).toEqual([
      { statusId: 'dia-doing', taskIds: ['c'] },
    ]);
    expect(resolveSend(board, tasks, ['a', 'c'], 'category:done')).toEqual([
      { statusId: 'thr-done', taskIds: ['a'] },
      { statusId: 'dia-done', taskIds: ['c'] },
    ]);
  });
});

describe('the workspace board with lanes', () => {
  const data = (): BoardData => ({
    project: workspace([thr, cat, dia]),
    tasks: [
      task('a', 'thr', 'thr-review'),
      task('b', 'cat', 'cat-review'),
      task('c', 'dia', 'dia-doing'),
      task('d', 'cat', 'cat-merging'),
      task('sub', 'thr', 'thr-ideas', { parentId: 'a' }),
    ],
  });
  const actions = { rename: () => {}, place: () => true, send: () => true };
  const review = laneOf({ name: 'Review', category: 'active' });

  beforeEach(() => {
    localStorage.clear();
    board.set(initialBoard());
    receiveBoard(data(), actions);
  });

  it('lists and counts a column’s cards across projects', () => {
    expect(listTasks(board.get(), review).map((item) => item.id)).toEqual(['a', 'b']);
    expect(countIn(board.get(), review)).toBe(2);
    expect(countIn(board.get(), laneOf({ name: 'Merging', category: 'active' }))).toBe(1);
    expect(countIn(board.get(), 'category:active')).toBe(4);
    expect(foldingColumnOf(current().project, current().tasks[2]!)).toBe('category:active');
    expect(foldingColumnOf(current().project, current().tasks[2]!, ['dia'])).toBe(
      'lane:active:doing',
    );
  });

  it('chooses several projects, keeps them per workspace and mirrors only theirs', () => {
    toggleProjectFilter('thr');
    toggleProjectFilter('cat');
    expect(board.get().filter.projectIds).toEqual(['thr', 'cat']);
    expect(shownTasks(board.get()).map((item) => item.id)).toEqual(['a', 'b', 'd']);
    expect(JSON.parse(localStorage.getItem('throw-board-projects:workspace:w')!)).toEqual([
      'thr',
      'cat',
    ]);
    // Counts for each project leave out the project choice itself.
    expect(facetCounts(current(), board.get().filter, false).projects).toEqual(
      new Map([
        ['thr', 1],
        ['cat', 2],
        ['dia', 1],
      ]),
    );

    // Leaving the board and coming back, or reloading, keeps them.
    receiveBoard({ ...data(), project: { ...data().project, id: 'workspace:other' } }, actions);
    expect(board.get().filter.projectIds).toEqual([]);
    receiveBoard(data(), actions);
    expect(board.get().filter.projectIds).toEqual(['thr', 'cat']);

    // Closing the search keeps them; clearing every filter lets them go.
    setFilter({ query: 'x', sizes: [2] });
    closeSearch();
    expect(board.get().filter).toMatchObject({ query: '', sizes: [], projectIds: ['thr', 'cat'] });
    clearFilters();
    expect(board.get().filter.projectIds).toEqual([]);
    expect(JSON.parse(localStorage.getItem('throw-board-projects:workspace:w')!)).toEqual([]);
  });

  it('leaves a chosen project out while it is gone and brings it back when it returns', () => {
    toggleProjectFilter('dia');
    const without = data();
    const members = without.project.members!.filter((member) => member.id !== 'dia');
    receiveBoard({ ...without, project: { ...without.project, members } }, actions);
    expect(board.get().filter.projectIds).toEqual([]);
    receiveBoard(data(), actions);
    expect(board.get().filter.projectIds).toEqual(['dia']);
  });

  it('moves cards dropped on a lane to each one’s own status', () => {
    const sent: [string[], string][] = [];
    receiveBoard(data(), {
      ...actions,
      send: (ids, statusId) => (sent.push([ids, statusId]), true),
    });
    sendTasks(['c', 'd'], review);
    expect(sent).toEqual([[['d'], 'cat-review']]);
    sendTasks(['a', 'c'], laneOf({ name: 'Done', category: 'done' }));
    expect(sent.slice(1)).toEqual([
      [['a'], 'thr-done'],
      [['c'], 'dia-done'],
    ]);
  });

  it('promotes a subtask into a lane only where its status mirrors there', () => {
    expect(promotionPlace('sub', review, 3, 0)).toBeNull();
    expect(
      promotionPlace('sub', laneOf({ name: 'Ideas', category: 'backlog' }), 3, 0),
    ).toMatchObject({ statusId: 'thr-ideas', priority: 3 });
  });
});

describe('the workspace board as one project’s board', () => {
  const bou = project('bou', [
    ...playbook('bou').slice(0, 3),
    // Spelled its own way, still the same lane.
    status('bou', ' review ', 'active'),
    ...playbook('bou').slice(4),
  ]);
  const data = (): BoardData => ({
    project: workspace([thr, bou, dia]),
    tasks: [
      task('a', 'thr', 'thr-review'),
      task('b', 'bou', 'bou-review'),
      task('c', 'dia', 'dia-doing'),
      task('i', 'bou', 'bou-ideas'),
    ],
  });

  it('takes the lanes as its statuses while the shown projects’ statuses all match', () => {
    const given = data();
    expect(alignedBoard(given, [])).toBeNull();
    expect(alignedBoard(given, ['thr', 'dia'])).toBeNull();
    const aligned = alignedBoard(given, ['thr', 'bou'])!;
    expect(aligned).toBe(alignedBoard(given, ['thr', 'bou']));
    expect(isAligned(aligned.project)).toBe(true);
    expect(isAligned(given.project)).toBe(false);
    expect(aligned.project.statuses.map((item) => [item.id, item.name, item.isDefault])).toEqual([
      ['lane:backlog:ideas', 'Ideas', true],
      ['lane:active:next', 'Next', true],
      ['lane:active:implementation', 'Implementation', false],
      ['lane:active:review', 'Review', false],
      ['lane:active:merging', 'Merging', false],
      ['lane:done:done', 'Done', true],
      ['lane:cancelled:cancelled', 'Cancelled', true],
    ]);
    expect(aligned.tasks.map((item) => item.statusId)).toEqual([
      'lane:active:review',
      'lane:active:review',
      // A project the board does not show keeps its own.
      'dia-doing',
      'lane:backlog:ideas',
    ]);
    const own = aligned.project.members!.find((member) => member.id === 'bou')!;
    expect(own.statuses.find((item) => item.id === 'lane:active:review')?.name).toBe('Review');
    // A blocker's own status finds its lane.
    expect(statusLane(aligned.project, 'bou-review')).toBe('lane:active:review');
    // One project alone always matches itself.
    expect(isAligned(alignedBoard(given, ['dia'])!.project)).toBe(true);
  });

  it('stands an open subtask of a closed parent alone in a project the scope leaves out (THR-288)', () => {
    const given: BoardData = {
      ...data(),
      tasks: [
        ...data().tasks,
        task('epic', 'dia', 'dia-done', { closedAt: 1 }),
        task('follow-up', 'dia', 'dia-doing', { parentId: 'epic' }),
      ],
    };
    const aligned = alignedBoard(given, ['thr', 'bou'])!;
    // Dia's statuses are its own there, not the lanes'.
    expect(subtasksAlone(aligned)).toEqual(new Set(['follow-up']));
    // Its project's count is what choosing it would show: the epic and its follow-up.
    expect(facetCounts(aligned, EMPTY_FILTER, false).projects.get('dia')).toBe(3);
    expect(facetCounts(given, EMPTY_FILTER, false).projects.get('dia')).toBe(3);
  });

  it('writes each move to the task’s own status of the lane', () => {
    const given = data();
    const writes = alignedWrites(given, ['thr', 'bou']);
    expect(writes.create).toBeUndefined();
    expect(alignedWrites(given, ['bou']).create).toBeTypeOf('function');
    expect(ownStatusId(given, 'b', 'lane:active:merging')).toBe('bou-merging');
    expect(ownStatusId(given, 'a', 'lane:done:done')).toBe('thr-done');
    expect(ownStatusId(given, 'a', 'thr-next')).toBe('thr-next');
  });

  it('moves, lists and counts by lane on the board', () => {
    const sent: [string[], string][] = [];
    localStorage.clear();
    localStorage.setItem('throw-board-projects:workspace:w', JSON.stringify(['thr', 'bou']));
    board.set(initialBoard());
    const given = data();
    receiveBoard(alignedBoard(given, ['thr', 'bou'])!, {
      rename: () => {},
      place: () => true,
      send: (ids, statusId) => (sent.push([ids, statusId]), true),
    });
    expect(listTasks(board.get(), 'status:lane:active:review').map((item) => item.id)).toEqual([
      'a',
      'b',
    ]);
    expect(listTasks(board.get(), 'backlog').map((item) => item.id)).toEqual(['i']);
    expect(countIn(board.get(), 'lane:active:review')).toBe(2);
    sendTasks(['a', 'i'], 'lane:active:merging');
    expect(sent).toEqual([[['a', 'i'], 'lane:active:merging']]);
  });
});

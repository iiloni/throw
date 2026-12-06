import { beforeEach, describe, expect, it } from 'vitest';
import { facetCounts } from './filter';
import {
  type BoardData,
  type Category,
  laneOf,
  type Project,
  resolveSend,
  type Status,
  shownMembers,
  statusColumn,
  statusKey,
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

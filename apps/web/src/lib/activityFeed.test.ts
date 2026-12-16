import type {
  ActivityChange,
  ActivityEntry,
  Comment,
  CommentBody,
  Mentionable,
  Project,
  Task,
} from '@throw/shared';
import { mentionHref } from '@throw/shared';
import { describe, expect, it, vi } from 'vitest';

// The module's hook reads the synced collections, which open the device's database on import.
const synced = vi.hoisted(() => ({
  entries: [] as unknown[],
  comments: [] as unknown[],
  tasks: [] as unknown[],
  projects: [] as unknown[],
  mentionables: [] as unknown[],
  localReady: true,
}));
vi.mock('./collections', () => ({
  signedInUserId: 'me',
  useActivity: () => synced.entries,
  useLocalRowsReady: () => synced.localReady,
  useComments: () => synced.comments,
  useProjects: () => ({ projects: synced.projects, isLoading: false }),
  useStatuses: () => ({ statuses: [], isLoading: false }),
  useTasks: () => ({ tasks: synced.tasks, isLoading: false }),
}));
vi.mock('./mentionables', () => ({ useMentionables: () => synced.mentionables }));

const { act, renderHook } = await import('@testing-library/react');
const {
  ALL_ACTIVITY,
  actorClass,
  activityDays,
  buildActivityFeed,
  compareActivity,
  createActivityFormatter,
  entryKind,
  filterActivity,
  formatActivity,
  FOLD_WINDOW_MS,
  foldActivity,
  groupActivity,
  groupByTask,
  indexActivity,
  localDayKey,
  UNREAD_ITEMS,
  unreadActivity,
  unreadCards,
  useActivityFeed,
  useUnreadActivity,
} = await import('./activityFeed');
const { entryLines } = await import('@/components/TaskDetails/history');

// Ids are UUIDs where the schemas say so; these only need to sort and be distinct.
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WS = id(900);
const OTHER_WS = id(901);
const AGENT = id(800);

const project = (n: number, changes: Partial<Project> = {}): Project => ({
  id: id(100 + n),
  workspaceId: WS,
  name: `Project ${n}`,
  color: 'teal',
  icon: null,
  position: 'a0',
  key: `P${n}`,
  priorityNames: ['', '', '', '', ''],
  deletedAt: null,
  ...changes,
});

const task = (n: number, projectN: number, changes: Partial<Task> = {}): Task => ({
  id: id(200 + n),
  workspaceId: WS,
  projectId: id(100 + projectN),
  number: n,
  title: `Task ${n}`,
  description: null,
  descriptionVersion: null,
  statusId: id(300),
  priority: 3,
  size: null,
  position: 'a0',
  primaryTagId: null,
  parentId: null,
  closedAt: null,
  deletedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  ...changes,
});

const statusChange: ActivityChange = {
  field: 'statusId',
  previous: id(300),
  requested: id(301),
  previousName: 'Next',
  requestedName: 'Review',
  applied: true,
};
const titleChange: ActivityChange = {
  field: 'title',
  previous: 'Old',
  requested: 'New',
  applied: true,
};

const entry = (
  n: number,
  taskN: number,
  at: string,
  changes: Partial<ActivityEntry> = {},
): ActivityEntry => ({
  id: id(400 + n),
  workspaceId: WS,
  projectId: id(101),
  taskId: id(200 + taskN),
  userId: 'me',
  viaTokenName: null,
  viaAgentId: null,
  kind: 'updated',
  changes: [titleChange],
  createdAt: at,
  ...changes,
});

const body = (...content: unknown[]): CommentBody => [{ type: 'paragraph', content }];
const text = (value: string) => ({ type: 'text', text: value, styles: {} });

const comment = (
  n: number,
  taskN: number,
  at: string | null,
  changes: Partial<Comment> = {},
): Comment => ({
  id: id(500 + n),
  workspaceId: WS,
  projectId: id(101),
  taskId: id(200 + taskN),
  userId: 'me',
  viaTokenName: null,
  viaAgentId: null,
  replyToId: null,
  body: body(text(`Comment ${n}`)),
  createdAt: at,
  editedAt: null,
  ...changes,
});

const mentionables: Mentionable[] = [
  { kind: 'person', id: 'me', name: 'Ilona', connected: true },
  { kind: 'person', id: 'friend', name: 'Sam', connected: true },
  { kind: 'agent', id: AGENT, name: 'Orchestrator', connected: true },
];

const projects = [project(1), project(2), project(3, { deletedAt: '2026-12-02T00:00:00.000Z' })];
const tasks = [
  task(1, 1),
  task(2, 2),
  task(3, 1, { deletedAt: '2026-12-02T00:00:00.000Z' }),
  task(4, 3),
  task(5, 1, { parentId: id(203) }),
  task(6, 1, { parentId: id(201) }),
];

const sources = (
  entries: ActivityEntry[],
  comments: Comment[] = [],
  extra: { currentUserId?: string | null } = {},
) => ({
  entries,
  comments,
  tasks,
  projects,
  statuses: [],
  mentionables,
  currentUserId: extra.currentUserId === undefined ? 'me' : extra.currentUserId,
});

describe('indexActivity', () => {
  it('merges log entries and comments newest first', () => {
    const refs = indexActivity(
      sources(
        [entry(1, 1, '2026-12-10T09:00:00.000Z'), entry(2, 2, '2026-12-10T11:00:00.000Z')],
        [comment(1, 1, '2026-12-10T10:00:00.000Z')],
      ),
      WS,
    );
    expect(refs.map((ref) => ref.id)).toEqual([id(402), id(501), id(401)]);
    expect(refs.map((ref) => ref.type)).toEqual(['entry', 'comment', 'entry']);
    expect(refs[0]!.project.id).toBe(id(102));
  });

  it('breaks ties by id, the same way every time', () => {
    const at = '2026-12-10T09:00:00.000Z';
    const rows = [entry(1, 1, at), entry(3, 1, at), entry(2, 1, at)];
    const once = indexActivity(sources(rows, [comment(9, 1, at)]), WS).map((ref) => ref.id);
    const again = indexActivity(sources([...rows].reverse(), [comment(9, 1, at)]), WS).map(
      (ref) => ref.id,
    );
    expect(once).toEqual([id(509), id(403), id(402), id(401)]);
    expect(again).toEqual(once);
  });

  it('puts comments not yet synced first, newest written first', () => {
    const refs = indexActivity(
      sources(
        [entry(1, 1, '2026-12-10T09:00:00.000Z')],
        [comment(1, 1, null), comment(2, 1, null), comment(3, 1, '2026-12-11T09:00:00.000Z')],
      ),
      WS,
    );
    expect(refs.map((ref) => ref.id)).toEqual([id(502), id(501), id(503), id(401)]);
  });

  it('keeps to the workspace and leaves out rows whose task is not held', () => {
    const refs = indexActivity(
      sources([
        entry(1, 1, '2026-12-10T09:00:00.000Z'),
        entry(2, 1, '2026-12-10T09:00:00.000Z', { workspaceId: OTHER_WS }),
        entry(3, 99, '2026-12-10T09:00:00.000Z'),
        entry(4, 1, '2026-12-10T09:00:00.000Z', { changes: [] }),
      ]),
      WS,
    );
    expect(refs.map((ref) => ref.id)).toEqual([id(401)]);
  });

  it('leaves out trashed tasks, their subtasks and trashed projects unless asked', () => {
    const rows = [
      entry(1, 1, '2026-12-10T09:00:00.000Z'),
      entry(3, 3, '2026-12-10T09:00:00.000Z'),
      entry(4, 4, '2026-12-10T09:00:00.000Z'),
      entry(5, 5, '2026-12-10T09:00:00.000Z'),
      entry(6, 6, '2026-12-10T09:00:00.000Z'),
    ];
    const comments = [comment(3, 3, '2026-12-10T09:00:00.000Z')];
    expect(indexActivity(sources(rows, comments), WS).map((ref) => ref.id)).toEqual([
      id(406),
      id(401),
    ]);
    const all = buildActivityFeed(sources(rows, comments), WS, ALL_ACTIVITY, {
      includeTrashed: true,
    });
    expect(all.total).toBe(6);
    const trashed = Object.fromEntries(all.items.map((item) => [item.id, item.task.trashed]));
    expect(trashed).toMatchObject({
      [id(401)]: false,
      [id(406)]: false,
      [id(403)]: true,
      [id(503)]: true,
      [id(404)]: true,
      [id(405)]: true,
    });
  });
});

describe('actorClass', () => {
  const row = (userId: string | null, viaTokenName: string | null, viaAgentId: string | null) => ({
    userId,
    viaTokenName,
    viaAgentId,
  });

  it('tells the reader, their agents, GitHub and other members apart', () => {
    expect(actorClass(row('me', null, null), 'me')).toBe('you');
    // The reader's own agent is still an agent.
    expect(actorClass(row('me', 'Laptop', AGENT), 'me')).toBe('agents');
    expect(actorClass(row('me', 'Laptop', null), 'me')).toBe('agents');
    expect(actorClass(row('friend', 'CI', null), 'me')).toBe('agents');
    expect(actorClass(row(null, 'GitHub', null), 'me')).toBe('github');
    expect(actorClass(row('friend', null, null), 'me')).toBe('others');
    expect(actorClass(row(null, null, null), 'me')).toBe('others');
    // A token a person named GitHub is not the integration.
    expect(actorClass(row('me', 'GitHub', null), 'me')).toBe('agents');
    expect(actorClass(row('me', null, null), null)).toBe('others');
  });

  it('names each as the task history does', () => {
    const at = '2026-12-10T09:00:00.000Z';
    const { items } = buildActivityFeed(
      sources([
        entry(1, 1, at),
        entry(2, 1, at, { viaTokenName: 'Laptop', viaAgentId: AGENT }),
        entry(3, 1, at, { viaTokenName: 'Orchestrator', viaAgentId: AGENT }),
        entry(4, 1, at, { userId: null, viaTokenName: 'GitHub' }),
        entry(5, 1, at, { userId: 'friend' }),
        entry(6, 1, at, { userId: 'stranger' }),
        entry(7, 1, at, { userId: null }),
        entry(8, 1, at, { viaTokenName: 'Old token', viaAgentId: id(801) }),
      ]),
      WS,
    );
    const actors = Object.fromEntries(items.map((item) => [item.id, item.actor]));
    expect(actors[id(401)]).toMatchObject({ type: 'user', class: 'you', name: 'You' });
    expect(actors[id(402)]).toMatchObject({
      type: 'agent',
      class: 'agents',
      name: 'Orchestrator (Laptop)',
      agentId: AGENT,
      isCurrentUser: true,
    });
    expect(actors[id(403)]!.name).toBe('Orchestrator');
    expect(actors[id(404)]).toMatchObject({
      type: 'github',
      class: 'github',
      name: 'GitHub',
      isCurrentUser: false,
    });
    expect(actors[id(405)]).toMatchObject({ type: 'user', class: 'others', name: 'Sam' });
    expect(actors[id(406)]!.name).toBe('Another member');
    expect(actors[id(407)]!.name).toBe('Deleted member');
    expect(actors[id(408)]!.name).toBe('Old token');
  });
});

describe('entryKind', () => {
  it('counts a status move as status, and creation and other edits as other', () => {
    expect(entryKind({ kind: 'updated', changes: [statusChange] })).toBe('status');
    expect(entryKind({ kind: 'updated', changes: [titleChange, statusChange] })).toBe('status');
    expect(entryKind({ kind: 'updated', changes: [titleChange] })).toBe('other');
    expect(entryKind({ kind: 'created', changes: [{ ...statusChange, previous: null }] })).toBe(
      'other',
    );
  });

  it('leaves out a refused move and one to the status the task already had', () => {
    const refused = { ...statusChange, applied: false, reason: 'stale' as const };
    const same = { ...statusChange, requested: statusChange.previous };
    expect(entryKind({ kind: 'updated', changes: [refused] })).toBe('other');
    expect(entryKind({ kind: 'updated', changes: [same, titleChange] })).toBe('other');
  });
});

describe('filterActivity', () => {
  const at = (hour: number) => `2026-12-10T${String(hour).padStart(2, '0')}:00:00.000Z`;
  const refs = indexActivity(
    sources(
      [
        entry(1, 1, at(1), { changes: [statusChange] }),
        entry(2, 2, at(2), { changes: [statusChange], userId: 'friend' }),
        entry(3, 1, at(3), { viaTokenName: 'Laptop', viaAgentId: AGENT }),
        entry(4, 2, at(4), { userId: null, viaTokenName: 'GitHub', changes: [statusChange] }),
        entry(5, 1, at(5), { kind: 'created' }),
      ],
      [
        comment(1, 1, at(6)),
        comment(2, 2, at(7), { userId: 'friend' }),
        comment(3, 1, at(8), { viaTokenName: 'Laptop', viaAgentId: AGENT }),
      ],
    ),
    WS,
  );
  const ids = (filter: Partial<typeof ALL_ACTIVITY>) =>
    filterActivity(refs, { ...ALL_ACTIVITY, ...filter }).map((ref) => ref.id);

  it('passes everything with no filter, as the same list', () => {
    expect(filterActivity(refs, ALL_ACTIVITY)).toBe(refs);
  });

  it('narrows by project, actor and kind', () => {
    expect(ids({ projectId: id(102) })).toEqual([id(502), id(404), id(402)]);
    expect(ids({ actor: 'you' })).toEqual([id(501), id(405), id(401)]);
    expect(ids({ actor: 'agents' })).toEqual([id(503), id(403)]);
    expect(ids({ actor: 'github' })).toEqual([id(404)]);
    expect(ids({ actor: 'others' })).toEqual([id(502), id(402)]);
    expect(ids({ kind: 'comments' })).toEqual([id(503), id(502), id(501)]);
    expect(ids({ kind: 'status' })).toEqual([id(404), id(402), id(401)]);
    expect(ids({ kind: 'other' })).toEqual([id(405), id(403)]);
  });

  it('combines them', () => {
    expect(ids({ projectId: id(101), actor: 'agents', kind: 'comments' })).toEqual([id(503)]);
    expect(ids({ projectId: id(102), actor: 'others', kind: 'status' })).toEqual([id(402)]);
    expect(ids({ projectId: id(102), actor: 'you' })).toEqual([]);
    expect(ids({ actor: 'you', kind: 'status' })).toEqual([id(401)]);
  });
});

describe('formatting', () => {
  it('words entries with the task history’s own lines', () => {
    const at = '2026-12-10T09:00:00.000Z';
    const moved = entry(1, 1, at, { changes: [statusChange, titleChange] });
    const created = entry(2, 1, at, {
      kind: 'created',
      changes: [{ ...statusChange, previous: null, previousName: null }],
    });
    const { items } = buildActivityFeed(sources([moved, created]), WS);
    const first = items.find((item) => item.id === moved.id);
    const second = items.find((item) => item.id === created.id);
    if (first?.type !== 'entry' || second?.type !== 'entry') throw new Error('Expected entries');
    expect(first.lines).toEqual(
      entryLines(moved, {
        priorityNames: [],
        parentName: () => undefined,
        status: () => undefined,
      }),
    );
    expect(first.lead).toMatchObject({ kind: 'status', from: 'Next', to: 'Review' });
    expect(second.lead).toMatchObject({ kind: 'created', label: 'Created in', to: 'Review' });
    expect(first.task).toEqual({
      id: id(201),
      key: 'P1-1',
      title: 'Task 1',
      projectId: id(101),
      trashed: false,
    });
    expect(first.project).toEqual({
      id: id(101),
      name: 'Project 1',
      key: 'P1',
      color: 'teal',
      icon: null,
      deletedAt: null,
    });
  });

  it('names a parent by its key', () => {
    const at = '2026-12-10T09:00:00.000Z';
    const nested = entry(1, 6, at, {
      changes: [{ field: 'parentId', previous: null, requested: id(201), applied: true }],
    });
    const [item] = buildActivityFeed(sources([nested]), WS).items;
    if (item?.type !== 'entry') throw new Error('Expected an entry');
    expect(item.lead).toMatchObject({ label: 'Made a subtask of', to: 'P1-1' });
  });

  it('shows mentions by their names now, with reply and edit marks', () => {
    const mention = (kind: 'person' | 'agent', target: string, written: string) => ({
      type: 'link',
      href: mentionHref({ kind, id: target }),
      content: [text(`@${written}`)],
    });
    const at = '2026-12-10T09:00:00.000Z';
    const written = comment(1, 1, at, {
      body: body(
        text('Ask '),
        mention('agent', AGENT, 'Old name'),
        text(' and '),
        mention('person', 'friend', 'Samuel'),
        text(' and '),
        mention('person', 'gone', 'Left'),
      ),
      replyToId: id(599),
      editedAt: '2026-12-10T10:00:00.000Z',
    });
    const [item] = buildActivityFeed(sources([], [written]), WS).items;
    if (item?.type !== 'comment') throw new Error('Expected a comment');
    expect(item.excerpt).toBe('Ask @Orchestrator and @Sam and @Left');
    expect(JSON.stringify(item.body)).toContain('@Orchestrator');
    expect(JSON.stringify(item.body)).not.toContain('Old name');
    expect(item.replyToId).toBe(id(599));
    expect(item.edited).toBe(true);
    expect(item.kind).toBe('comments');
    expect(item.pending).toBe(false);
  });

  it('marks a comment not yet synced as pending', () => {
    const [item] = buildActivityFeed(sources([], [comment(1, 1, null)]), WS).items;
    expect(item).toMatchObject({ type: 'comment', pending: true, at: null, edited: false });
  });

  it('words a row again when its project changes', () => {
    const rows = [entry(1, 1, '2026-12-10T09:00:00.000Z')];
    const format = createActivityFormatter(sources(rows));
    const [before] = indexActivity(sources(rows), WS);
    expect(format(before!)).toMatchObject({
      project: { name: 'Project 1' },
      task: { key: 'P1-1' },
    });
    const renamed = projects.map((row) =>
      row.id === id(101) ? { ...row, name: 'Renamed', key: 'RN' } : row,
    );
    const [after] = indexActivity({ ...sources(rows), projects: renamed }, WS);
    expect(format(after!)).toMatchObject({ project: { name: 'Renamed' }, task: { key: 'RN-1' } });
  });

  it('words each row once per formatter', () => {
    const rows = [entry(1, 1, '2026-12-10T09:00:00.000Z')];
    const refs = indexActivity(sources(rows), WS);
    const format = createActivityFormatter(sources(rows));
    const first = format(refs[0]!);
    expect(format(refs[0]!)).toBe(first);
    expect(createActivityFormatter(sources(rows))(refs[0]!)).not.toBe(first);
  });
});

describe('pages', () => {
  const rows = Array.from({ length: 12 }, (_, n) =>
    entry(n, 1, `2026-12-10T${String(n).padStart(2, '0')}:00:00.000Z`),
  );

  it('words only the rows asked for and says whether there are more', () => {
    const refs = indexActivity(sources(rows), WS);
    const format = vi.fn(createActivityFormatter(sources(rows)));
    const page = formatActivity(refs, format, 5);
    expect(page.items.map((item) => item.id)).toEqual([11, 10, 9, 8, 7].map((n) => id(400 + n)));
    expect(page).toMatchObject({ total: 12, hasMore: true });
    expect(format).toHaveBeenCalledTimes(5);
    expect(formatActivity(refs, format, 12)).toMatchObject({ total: 12, hasMore: false });
    expect(formatActivity(refs, format, 50).items).toHaveLength(12);
    expect(formatActivity(refs, format)).toMatchObject({ total: 12, hasMore: false });
  });

  it('counts what the filter keeps', () => {
    const page = buildActivityFeed(
      sources(rows),
      WS,
      { ...ALL_ACTIVITY, kind: 'comments' },
      { limit: 5 },
    );
    expect(page).toEqual({ items: [], total: 0, hasMore: false });
  });

  it('indexes a large workspace quickly and words just the page', () => {
    const many: ActivityEntry[] = [];
    const comments: Comment[] = [];
    for (let n = 0; n < 20_000; n++) {
      const at = new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
      many.push({ ...entry(0, 1 + (n % 2), at), id: id(1_000_000 + n) });
      if (n % 4 === 0) comments.push({ ...comment(0, 1, at), id: id(2_000_000 + n) });
    }
    const started = performance.now();
    const page = buildActivityFeed(sources(many, comments), WS, ALL_ACTIVITY, { limit: 50 });
    const took = performance.now() - started;
    expect(page.total).toBe(25_000);
    expect(page.items).toHaveLength(50);
    expect(page.hasMore).toBe(true);
    // Generous for a loaded CI host; formatting all 25,000 rows takes far longer.
    expect(took).toBeLessThan(1_000);
  });
});

describe('activityDays', () => {
  const local = (y: number, m: number, d: number, h = 12) => new Date(y, m - 1, d, h).toISOString();
  const now = new Date(2026, 11, 13, 15);

  it('groups newest-first rows under their local days, named from now', () => {
    const { items } = buildActivityFeed(
      sources(
        [
          entry(1, 1, local(2026, 12, 13, 9)),
          entry(2, 1, local(2026, 12, 13, 1)),
          entry(3, 1, local(2026, 12, 12, 23)),
          entry(4, 1, local(2026, 12, 1)),
          entry(5, 1, local(2025, 6, 1)),
        ],
        [comment(1, 1, null)],
      ),
      WS,
    );
    const days = activityDays(items, now);
    expect(days.map((day) => day.key)).toEqual([
      '2026-12-13',
      '2026-12-12',
      '2026-12-01',
      '2025-06-01',
    ]);
    expect(days.map((day) => day.label.length > 0)).toEqual([true, true, true, true]);
    expect(days[0]!.label).toBe('Today');
    expect(days[1]!.label).toBe('Yesterday');
    expect(days[0]!.items.map((item) => item.id)).toEqual([id(501), id(401), id(402)]);
    expect(days[3]!.label).toContain('2025');
  });

  it('keys a time by its local day', () => {
    expect(localDayKey(new Date(2026, 0, 2, 0, 30).toISOString())).toBe('2026-01-02');
    expect(localDayKey(new Date(2026, 0, 1, 23, 59).toISOString())).toBe('2026-01-01');
  });
});

describe('compareActivity', () => {
  it('orders newest first, undated first, then by id', () => {
    const rows = [
      { id: 'b', at: '2026-01-01T00:00:00.000Z' },
      { id: 'a', at: null },
      { id: 'c', at: '2026-01-01T00:00:00.000Z' },
      { id: 'd', at: '2026-01-02T00:00:00.000Z' },
      { id: 'e', at: null },
    ];
    expect([...rows].sort(compareActivity).map((row) => row.id)).toEqual(['e', 'a', 'd', 'c', 'b']);
  });
});

describe('useActivityFeed', () => {
  it('pages through the feed and starts again from one page when the filter changes', () => {
    const rows = Array.from({ length: 7 }, (_, n) =>
      entry(n, 1 + (n % 2), `2026-12-10T0${n}:00:00.000Z`),
    );
    Object.assign(synced, {
      entries: rows,
      comments: [comment(1, 1, '2026-12-11T00:00:00.000Z')],
      tasks,
      projects,
      mentionables,
    });
    const { result, rerender } = renderHook(
      ({ filter }) => useActivityFeed(WS, filter, { pageSize: 3 }),
      { initialProps: { filter: ALL_ACTIVITY } },
    );
    expect(result.current.items.map((item) => item.id)).toEqual([id(501), id(406), id(405)]);
    expect(result.current).toMatchObject({ total: 8, hasMore: true, isLoading: false });
    act(() => result.current.loadMore());
    expect(result.current.items).toHaveLength(6);
    act(() => result.current.loadMore());
    expect(result.current).toMatchObject({ total: 8, hasMore: false });
    expect(result.current.items).toHaveLength(8);

    rerender({ filter: { ...ALL_ACTIVITY, projectId: id(101) } });
    expect(result.current.items.map((item) => item.id)).toEqual([id(501), id(406), id(404)]);
    expect(result.current).toMatchObject({ total: 5, hasMore: true });
  });

  it('is loading until the log and comments have read the device', () => {
    synced.localReady = false;
    const { result } = renderHook(() => useActivityFeed(WS));
    expect(result.current.isLoading).toBe(true);
    synced.localReady = true;
  });
});

describe('foldActivity', () => {
  const at = (minute: number, second = 0) =>
    new Date(Date.UTC(2026, 11, 13, 9, minute, second)).toISOString();
  const agent = { viaTokenName: 'Agent', viaAgentId: AGENT };
  const fold = (entries: ActivityEntry[], comments: Comment[] = []) =>
    foldActivity(buildActivityFeed(sources(entries, comments), WS).items).map((group) =>
      group.items.map((item) => item.id),
    );

  it('folds one hand’s run on a task within the window into one card, newest first', () => {
    expect(fold([entry(1, 1, at(4)), entry(2, 1, at(2))], [comment(1, 1, at(3))])).toEqual([
      [id(401), id(501), id(402)],
    ]);
  });

  it('starts a new card past the window, measured from the card’s first row', () => {
    const minutes = FOLD_WINDOW_MS / 60_000;
    // Each a minute apart, so only the span from the first ends the card, and the newest row,
    // which came last, is the one left over: a row arriving never splits a card shown.
    const rows = Array.from({ length: minutes + 2 }, (_, n) => entry(n + 1, 1, at(30 - n)));
    const groups = fold(rows);
    expect(groups.map((group) => group.length)).toEqual([1, minutes + 1]);
    expect(fold([entry(1, 1, at(20)), entry(2, 1, at(20 - minutes))])).toHaveLength(1);
    expect(fold([entry(1, 1, at(20)), entry(2, 1, at(19 - minutes, 59))])).toHaveLength(2);
  });

  it('starts a new card for another hand, an agent apart from the person behind it', () => {
    expect(
      fold([
        entry(1, 1, at(5)),
        entry(2, 1, at(4), agent),
        entry(3, 1, at(3), agent),
        entry(4, 1, at(2), { userId: 'friend' }),
        entry(5, 1, at(1)),
      ]),
    ).toEqual([[id(401)], [id(402), id(403)], [id(404)], [id(405)]]);
  });

  it('starts a new card when another task’s row comes between', () => {
    expect(
      fold([entry(1, 1, at(5)), entry(2, 2, at(4)), entry(3, 1, at(3)), entry(4, 1, at(2))]),
    ).toEqual([[id(401)], [id(402)], [id(403), id(404)]]);
  });

  it('keys a card by its first row, which stays as rows join it, and names its task', () => {
    const [group] = foldActivity(
      buildActivityFeed(sources([entry(1, 1, at(2), agent), entry(2, 1, at(1), agent)]), WS).items,
    );
    expect(group).toMatchObject({ id: id(402), task: { id: id(201) } });
    expect(group!.items.map((item) => item.actor.agentId)).toEqual([AGENT, AGENT]);
  });

  it('folds comments not yet synced only with each other', () => {
    expect(fold([entry(1, 1, at(5))], [comment(1, 1, null), comment(2, 1, null)])).toEqual([
      [id(502), id(501)],
      [id(401)],
    ]);
  });
});

describe('groupByTask', () => {
  it('gathers a task’s rows into one group, where its newest row stands', () => {
    const { items } = buildActivityFeed(
      sources(
        [
          entry(1, 1, '2026-12-13T09:00:00.000Z'),
          entry(2, 2, '2026-12-13T08:00:00.000Z'),
          entry(3, 1, '2026-12-13T07:00:00.000Z'),
        ],
        [comment(1, 2, '2026-12-13T10:00:00.000Z')],
      ),
      WS,
    );
    const groups = groupByTask(items);
    expect(groups.map((group) => group.id)).toEqual([id(202), id(201)]);
    expect(groups.map((group) => group.items.map((item) => item.id))).toEqual([
      [id(501), id(402)],
      [id(401), id(403)],
    ]);
    expect(groupActivity(items, 'task')).toEqual(groups);
    expect(groupActivity(items, 'time')).toHaveLength(4);
  });
});

describe('unreadCards', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 13, 9, minute)).toISOString();
  const friend = { userId: 'friend' };
  const { items } = buildActivityFeed(
    sources([
      entry(1, 1, at(30), friend),
      entry(2, 2, at(29), friend),
      entry(3, 1, at(28), friend),
      entry(4, 1, at(27), friend),
    ]),
    WS,
  );
  const of = (taskN: number) => items.filter((item) => item.task.id === id(200 + taskN));
  const rows = [
    { taskId: id(201), lastEventAt: at(30) },
    { taskId: id(202), lastEventAt: at(29) },
    // Its rows not on the device yet: the folded summary stands for them, at its latest event.
    { taskId: id(203), lastEventAt: at(40) },
  ];
  const activity = new Map([
    [id(201), { items: of(1), total: 5 }],
    [id(202), { items: of(2), total: 1 }],
  ]);

  it('by task, draws a card per notification in its order', () => {
    const cards = unreadCards(rows, activity, 'task');
    expect(cards.map((card) => [card.key, card.items.length, card.total, card.lead])).toEqual([
      [id(201), 3, 5, true],
      [id(202), 1, 1, true],
      [id(203), 0, 0, true],
    ]);
  });

  it('by time, folds the unread activity as it happened, another task between parting a burst', () => {
    const cards = unreadCards(rows, activity, 'time');
    expect(cards.map((card) => card.items.map((item) => item.id))).toEqual([
      [],
      [id(401)],
      [id(402)],
      [id(403), id(404)],
    ]);
    expect(cards.map((card) => card.row.taskId)).toEqual([id(203), id(201), id(202), id(201)]);
    // The newest card of a task leads it; its oldest counts the rows not worded.
    expect(cards.map((card) => card.lead)).toEqual([true, true, true, false]);
    expect(cards.map((card) => card.total)).toEqual([0, 1, 1, 4]);
    expect(cards[0]!.at).toBe(at(40));
    expect(new Set(cards.map((card) => card.key)).size).toBe(4);
  });
});

describe('unreadActivity', () => {
  const agent = { userId: 'me', viaTokenName: 'Agent', viaAgentId: AGENT };
  const refs = indexActivity(
    sources(
      [
        entry(1, 1, '2026-12-13T01:00:00.000Z', { ...agent, changes: [statusChange] }),
        entry(2, 1, '2026-12-13T02:00:00.000Z', { ...agent }),
        // The reader's own hand never notifies.
        entry(3, 1, '2026-12-13T03:00:00.000Z'),
        entry(4, 1, '2026-12-13T04:00:00.000Z', { ...agent, changes: [statusChange] }),
      ],
      [
        comment(1, 1, '2026-12-13T05:00:00.000Z', { userId: 'friend' }),
        comment(2, 1, '2026-12-13T06:00:00.000Z', { userId: 'friend' }),
      ],
    ),
    WS,
  );
  const ids = (map: Map<string, { id: string }[]>) => map.get(id(201))?.map((ref) => ref.id);

  it('tells what others did since the task was last read, newest first', () => {
    const unread = unreadActivity(
      [{ taskId: id(201), readAt: '2026-12-13T01:30:00.000Z', eventCount: 3 }],
      refs,
    );
    expect(ids(unread)).toEqual([id(502), id(501), id(404), id(402)]);
  });

  it('never read, reaches back to the event its count began with', () => {
    expect(ids(unreadActivity([{ taskId: id(201), readAt: null, eventCount: 3 }], refs))).toEqual([
      id(502),
      id(501),
      id(404),
    ]);
    // Fewer notifying events on the device than counted: all of them.
    expect(ids(unreadActivity([{ taskId: id(201), readAt: null, eventCount: 9 }], refs))).toEqual([
      id(502),
      id(501),
      id(404),
      id(402),
      id(401),
    ]);
  });

  it('is empty once read through, and for a task with nothing on the device', () => {
    const unread = unreadActivity(
      [
        { taskId: id(201), readAt: '2026-12-13T06:00:00.000Z', eventCount: 1 },
        { taskId: id(202), readAt: null, eventCount: 1 },
      ],
      refs,
    );
    expect(ids(unread)).toEqual([]);
    expect(unread.get(id(202))).toEqual([]);
  });

  it('words a few of each task’s rows and counts the rest', () => {
    Object.assign(synced, {
      entries: Array.from({ length: UNREAD_ITEMS + 2 }, (_, n) =>
        entry(n, 1, new Date(Date.UTC(2026, 11, 13, 0, n)).toISOString(), { ...agent }),
      ),
      comments: [],
      tasks,
      projects,
      mentionables,
    });
    const row = {
      userId: 'me',
      taskId: id(201),
      workspaceId: WS,
      projectId: id(101),
      lastEventAt: '2026-12-13T07:00:00.000Z',
      readAt: '2026-12-12T00:00:00.000Z',
      eventCount: UNREAD_ITEMS + 2,
      kinds: ['status' as const],
      hasMention: false,
      latestKind: 'status' as const,
      latestActor: { kind: 'github' as const },
      latestSummary: { taskKey: 'P1-1', title: 'Task 1' },
    };
    const { result } = renderHook(() => useUnreadActivity([row], WS));
    const told = result.current.get(id(201))!;
    expect(told.total).toBe(UNREAD_ITEMS + 2);
    expect(told.items).toHaveLength(UNREAD_ITEMS);
    expect(told.items[0]!.id).toBe(id(400 + UNREAD_ITEMS + 1));
    expect(told.items.at(-1)!.id).toBe(id(402));
    expect(told.items[0]).toMatchObject({
      type: 'entry',
      actor: { type: 'agent', agentId: AGENT },
    });
  });
});

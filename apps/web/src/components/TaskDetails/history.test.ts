import type { ActivityChange, ActivityEntry } from '@throw/shared';
import { describe, expect, it } from 'vitest';
import {
  changedLine,
  changeLine,
  dayLabel,
  entryLines,
  entrySource,
  hasCommentText,
  historyDays,
  leadLine,
  relativeTime,
  relativeTimeChange,
  shortTime,
} from './history';

const context = {
  priorityNames: ['Urgent', '', '', '', 'Someday'],
  parentName: (id: string) => (id === 'parent' ? 'TASK-2' : undefined),
  status: () => undefined,
};
const change = (
  field: ActivityChange['field'],
  previous: unknown,
  requested: unknown,
  extra: Partial<ActivityChange> = {},
): ActivityChange => ({ field, previous, requested, applied: true, ...extra });
const entry = (
  changes: ActivityChange[],
  kind: ActivityEntry['kind'] = 'updated',
): ActivityEntry => ({
  id: 'update',
  workspaceId: 'workspace',
  projectId: 'project',
  taskId: 'task',
  userId: 'user',
  createdAt: '2026-10-19T12:00:00.000Z',
  changes,
  kind,
});

describe('history lines', () => {
  const merged = 'iiloni/throw#12 (merged)';
  const open = 'iiloni/throw#12 (open)';
  it.each([
    [
      change('title', 'Before', 'After'),
      { kind: 'title', label: 'Title', from: 'Before', to: 'After' },
    ],
    [
      change('title', '', 'After'),
      { kind: 'title', label: 'Title', from: 'Untitled', to: 'After' },
    ],
    [
      change('statusId', 'gone', 'next', { previousName: 'Testing', requestedName: 'Done' }),
      { kind: 'status', label: 'Status', from: 'Testing', to: 'Done', statusId: 'next' },
    ],
    [
      change('priority', 3, 1),
      { kind: 'priority', label: 'Priority', from: 'Default', to: 'Urgent', priority: 1 },
    ],
    [change('size', null, 3), { kind: 'size', label: 'Size', to: 'M' }],
    [change('size', 2, 4), { kind: 'size', label: 'Size', from: 'S', to: 'L' }],
    [change('size', 3, null), { kind: 'size', label: 'Size', from: 'M', to: 'None' }],
    [
      change('parentId', null, 'parent'),
      { kind: 'parent', label: 'Made a subtask of', to: 'TASK-2' },
    ],
    [
      change('parentId', 'parent', null),
      { kind: 'parent', label: 'Promoted from a subtask of', subject: 'TASK-2' },
    ],
    [
      change('parentId', 'parent', 'gone'),
      { kind: 'parent', label: 'Moved under', from: 'TASK-2', to: 'Unavailable parent' },
    ],
    [
      change('parentId', null, 'gone'),
      { kind: 'parent', label: 'Made a subtask of', to: 'Unavailable parent' },
    ],
    [
      change('primaryTagId', null, 'tag', { requestedName: 'Launch' }),
      { kind: 'tag', label: 'Primary tag', to: 'Launch' },
    ],
    [
      change('primaryTagId', 'tag', null, { previousName: 'Launch' }),
      { kind: 'tag', label: 'Primary tag', from: 'Launch', to: 'None' },
    ],
    [
      change('secondaryTags', null, 'tag', { requestedName: 'Press' }),
      { kind: 'tag', label: 'Tags', items: [{ added: true, name: 'Press' }] },
    ],
    [
      change('secondaryTags', 'tag', null, { previousName: 'Press' }),
      { kind: 'tag', label: 'Tags', items: [{ added: false, name: 'Press' }] },
    ],
    [change('trashed', false, true), { kind: 'trash', label: 'Moved to trash' }],
    [change('trashed', true, false), { kind: 'restore', label: 'Restored from trash' }],
    [change('description', 'v1', 'v2'), { kind: 'description', label: 'Description edited' }],
    [change('position', 'a0', 'a1'), { kind: 'order', label: 'Reordered' }],
    [change('future' as 'title', null, 'x'), { kind: 'field', label: 'Task field changed' }],
    [
      change('relations', null, 'other', { relation: 'blocked_by', requestedName: 'OPS-4' }),
      { kind: 'relation', label: 'Blocked by', to: 'OPS-4' },
    ],
    [
      change('relations', 'other', null, { relation: 'duplicated_by', previousName: 'APP-9' }),
      { kind: 'unlink', label: 'No longer duplicated by', subject: 'APP-9' },
    ],
    [
      change('relations', null, 'other', { requestedName: 'APP-1' }),
      { kind: 'relation', label: 'Related to', to: 'APP-1' },
    ],
    // GitHub's links are relations with a state in place of a role (ADR 0017).
    [
      change('relations', null, 'open', { requestedName: open }),
      { kind: 'relation', label: 'Linked', subject: 'iiloni/throw#12', to: 'Open', tone: 'green' },
    ],
    [
      change('relations', 'open', 'merged', { previousName: open, requestedName: merged }),
      {
        kind: 'merge',
        label: '',
        subject: 'iiloni/throw#12',
        from: 'Open',
        to: 'Merged',
        tone: 'violet',
      },
    ],
    [
      change('relations', 'draft', 'open', {
        previousName: 'iiloni/throw#12 (draft)',
        requestedName: open,
      }),
      {
        kind: 'pull',
        label: '',
        subject: 'iiloni/throw#12',
        from: 'Draft',
        to: 'Open',
        tone: 'green',
      },
    ],
    [
      change('relations', 'open', null, { previousName: open }),
      { kind: 'unlink', label: 'Unlinked', subject: 'iiloni/throw#12' },
    ],
  ])('tells %j', (item, expected) => expect(changeLine(item, context)).toEqual(expected));

  it('does not claim a change happened when another write already set the wanted value', () => {
    const note = (item: ActivityChange) => {
      const line = changeLine(item, context);
      expect(line.to).toBeUndefined();
      return line.note;
    };
    expect(note(change('title', 'Same', 'Same'))).toBe('Already Same');
    expect(note(change('priority', 3, 3))).toBe('Already Default');
    expect(note(change('parentId', null, null))).toBe('Already none');
    expect(note(change('trashed', true, true))).toBe('Already in the trash');
    expect(note(change('description', 'v1', 'v1'))).toBe('Already up to date');
    expect(note(change('secondaryTags', null, null))).toBe('Already removed');
    expect(note(change('secondaryTags', 'tag', 'tag', { requestedName: 'Press' }))).toBe(
      'Already had Press',
    );
  });

  it('states the requested value, the value that stood, and the refusal reason', () => {
    expect(
      changeLine(
        change('title', 'Server', 'Offline', { applied: false, reason: 'stale' }),
        context,
      ),
    ).toEqual({
      kind: 'title',
      label: 'Title',
      to: 'Offline',
      refused: { kept: 'Server', reason: 'changed before this synced' },
    });
    expect(
      changeLine(
        change('statusId', 'kept', 'gone', {
          previousName: 'Testing',
          applied: false,
          reason: 'invalid',
        }),
        context,
      ),
    ).toEqual({
      kind: 'status',
      label: 'Status',
      to: 'Unavailable status',
      refused: { kept: 'Testing', reason: 'no longer valid' },
    });
    expect(
      changeLine(
        change('secondaryTags', 'tag', null, {
          previousName: 'Press',
          applied: false,
          reason: 'stale',
        }),
        context,
      ),
    ).toMatchObject({ to: 'Remove Press', refused: { kept: 'Press' } });
    const refusedDescription = change('description', 'v1', 'v2', {
      applied: false,
      reason: 'stale',
      rejectedDocument: [{ content: 'SECRET' }],
    });
    const line = changeLine(refusedDescription, context);
    expect(line.refused?.kept).toBe('the existing description');
    expect(JSON.stringify(line)).not.toMatch(/SECRET|v1|v2/);
  });

  it('condenses creation and records a replaced status and rejected initial tags', () => {
    const lines = entryLines(
      entry(
        [
          change('title', null, 'Plan'),
          change('statusId', null, 'backlog', { requestedName: 'Backlog', reason: 'replaced' }),
          change('priority', null, 3),
          change('size', null, 3),
          change('secondaryTags', null, 'gone', { applied: false, reason: 'invalid' }),
        ],
        'created',
      ),
      context,
    );
    expect(lines).toMatchObject([
      { kind: 'created', label: 'Created in', to: 'Backlog' },
      { kind: 'status', note: 'Requested status unavailable, used Backlog' },
      {
        kind: 'tag',
        to: 'Unavailable tag',
        refused: { kept: 'none', reason: 'no longer valid' },
      },
    ]);
    expect(leadLine(lines)?.refused).toBeDefined();
  });

  it('keeps all fields of a write together without hiding a mixed refusal', () => {
    const lines = entryLines(
      entry([
        change('priority', 3, 5),
        change('title', 'Server', 'Offline', { applied: false, reason: 'stale' }),
      ]),
      context,
    );
    expect(lines).toHaveLength(2);
    expect(leadLine(lines)).toBe(lines[1]);
  });

  it('gathers a write’s tags into one line, apart from a refused one', () => {
    const lines = entryLines(
      entry([
        change('secondaryTags', null, 'a', { requestedName: 'Press' }),
        change('secondaryTags', null, 'gone', { applied: false, reason: 'invalid' }),
        change('secondaryTags', 'b', null, { previousName: 'Launch' }),
      ]),
      context,
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]?.items).toEqual([
      { added: true, name: 'Press' },
      { added: false, name: 'Launch' },
    ]);
  });

  it('leaves out where a moved task landed, and marks the write by its move', () => {
    const lines = entryLines(
      entry([
        change('priority', 3, 1),
        change('statusId', 'a', 'b', { previousName: 'Doing', requestedName: 'Done' }),
        change('position', 'a0', 'a1'),
      ]),
      context,
    );
    expect(lines.map((line) => line.kind)).toEqual(['priority', 'status']);
    expect(leadLine(lines)?.kind).toBe('status');
  });
});

describe('entrySource', () => {
  it('tells the integration from a token, also one named GitHub', () => {
    expect(entrySource({ userId: 'me', viaTokenName: null })).toBeNull();
    expect(entrySource({ userId: 'me' })).toBeNull();
    expect(entrySource({ userId: 'me', viaTokenName: 'Agent' })).toEqual({
      kind: 'token',
      name: 'Agent',
    });
    expect(entrySource({ userId: null, viaTokenName: 'GitHub' })?.kind).toBe('github');
    expect(entrySource({ userId: 'me', viaTokenName: 'GitHub' })?.kind).toBe('token');
  });
  it('names the agent a token acted as, and the token where its name differs', () => {
    expect(entrySource({ userId: 'me', viaTokenName: 'T3 Code laptop' }, 'Reviewer')).toEqual({
      kind: 'token',
      name: 'Reviewer (T3 Code laptop)',
    });
    expect(entrySource({ userId: 'me', viaTokenName: 'Reviewer' }, 'Reviewer')?.name).toBe(
      'Reviewer',
    );
    expect(entrySource({ userId: null, viaTokenName: 'GitHub' }, 'Reviewer')?.name).toBe('GitHub');
  });
});

describe('historyDays', () => {
  const at = (id: string, date: Date) => ({
    ...entry([change('priority', 3, 1)]),
    id,
    createdAt: date.toISOString(),
  });
  it('puts the newest first, under its day', () => {
    const days = historyDays([
      at('a', new Date(2026, 10, 18, 9)),
      at('b', new Date(2026, 10, 19, 9)),
      at('c', new Date(2026, 10, 19, 11)),
    ]);
    expect(days.map((day) => day.entries.map(({ id }) => id))).toEqual([['c', 'b'], ['a']]);
    expect(historyDays([])).toEqual([]);
  });
  it('names the near days and keeps a past year', () => {
    const now = new Date(2026, 10, 1, 0, 30);
    const label = (date: Date) => dayLabel(date.toISOString(), now);
    expect(label(new Date(2026, 10, 1, 0, 5))).toBe('Today');
    expect(label(new Date(2026, 9, 31, 23))).toBe('Yesterday');
    expect(label(new Date(2026, 2, 3))).not.toMatch(/2026/);
    expect(label(new Date(2025, 2, 3))).toMatch(/2025/);
  });
});

it('rejects empty editor scaffolding but accepts text in nested lists, links and tables', () => {
  expect(hasCommentText(null)).toBe(false);
  expect(
    hasCommentText([
      {
        id: 'not-content',
        type: 'paragraph',
        props: { color: 'red' },
        content: [{ type: 'text', text: '  ' }],
      },
    ]),
  ).toBe(false);
  for (const content of [
    [{ content: [{ type: 'link', content: [{ text: 'Link' }] }] }],
    [{ children: [{ content: [{ text: 'Nested' }] }] }],
    [{ content: { rows: [{ cells: [{ content: [{ text: 'Cell' }] }] }] } }],
  ])
    expect(hasCommentText(content)).toBe(true);
});

describe('shortTime', () => {
  const now = new Date(2026, 10, 19, 15, 0);
  const at = (date: Date) => date.toISOString();
  it('gives only the clock time for today', () => {
    const today = new Date(2026, 10, 19, 9, 5);
    expect(shortTime(at(today), now)).toBe(
      today.toLocaleTimeString(undefined, { timeStyle: 'short' }),
    );
  });
  it('leaves the year out within this year, and keeps it before', () => {
    expect(shortTime(at(new Date(2026, 2, 3, 9, 5)), now)).not.toMatch(/2026/);
    expect(shortTime(at(new Date(2025, 2, 3, 9, 5)), now)).toMatch(/2025/);
  });
});

describe('relativeTime', () => {
  const now = new Date(2026, 10, 19, 15, 0);
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  it('counts minutes and hours for the last few hours', () => {
    expect(relativeTime(ago(20_000), now)).toBe('Just now');
    expect(relativeTime(ago(5 * 60_000 + 30_000), now)).toMatch(/5/);
    expect(relativeTime(ago(2 * 3600_000 + 60_000), now)).toMatch(/2/);
  });
  it('gives the time itself after that, or for a time ahead of this clock', () => {
    const earlier = ago(7 * 3600_000);
    expect(relativeTime(earlier, now)).toBe(shortTime(earlier, now));
    const ahead = ago(-5 * 60_000);
    expect(relativeTime(ahead, now)).toBe(shortTime(ahead, now));
  });
  it('says when it next changes', () => {
    expect(relativeTimeChange(ago(90_000), now)).toBe(30_000);
    expect(relativeTimeChange(ago(3600_000 + 60_000), now)).toBe(3600_000 - 60_000);
    expect(relativeTimeChange(ago(7 * 3600_000), now)).toBeNull();
  });
});

describe('changedLine', () => {
  it('says a field changed without telling its values', () => {
    expect(changedLine('description')).toEqual({
      kind: 'description',
      label: 'Description edited',
    });
    expect(changedLine('priority')).toEqual({ kind: 'priority', label: 'Priority changed' });
    expect(changedLine('github')).toEqual({ kind: 'pull', label: 'GitHub link updated' });
    expect(changedLine('somethingNew')).toEqual({ kind: 'field', label: 'Task field changed' });
  });
});

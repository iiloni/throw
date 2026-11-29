import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ActivityChange, ActivityEntry } from '@throw/shared';
import { AnimatePresence, motion } from 'motion/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { TaskHistory } from './TaskHistory';

vi.mock('@/lib/collections', () => ({ signedInUserId: 'me' }));
vi.mock('@/lib/haptics', () => ({ haptics: { toggle: vi.fn() } }));

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  }));
});

const change = (fields: Partial<ActivityChange>): ActivityChange => ({
  field: 'priority',
  previous: 3,
  requested: 1,
  applied: true,
  ...fields,
});
const entry = (id: string, fields: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id,
  workspaceId: 'workspace',
  projectId: 'project',
  taskId: 'task',
  userId: 'me',
  kind: 'updated',
  createdAt: new Date(2026, 10, 19, 9, 5).toISOString(),
  changes: [change({})],
  ...fields,
});
const context = {
  priorityNames: ['Urgent', '', '', '', ''],
  parentName: () => undefined,
  status: () => ({ category: 'done' as const, color: null }),
};
const onRecover = vi.fn();
const list = (entries: ActivityEntry[]) => (
  <TaskHistory
    entries={entries}
    loading={false}
    today={new Date(2026, 10, 20).toDateString()}
    context={context}
    onRecoverDescription={onRecover}
  />
);
const show = (entries: ActivityEntry[]) => render(list(entries));

it('lists the newest entry first and names the days', () => {
  show([
    entry('old', { changes: [change({ field: 'title', previous: 'A', requested: 'B' })] }),
    entry('new', { createdAt: new Date(2026, 10, 20, 8).toISOString() }),
  ]);
  const rows = screen.getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent('Priority Default to Urgent');
  expect(rows[1]).toHaveTextContent('Title A to B');
  expect(screen.getAllByRole('heading').map((node) => node.textContent)).toEqual([
    'Today',
    'Yesterday',
  ]);
});

it('opens the room of an entry that arrives, even in a pane that entered without motion', () => {
  const pane = (entries: ActivityEntry[]) => (
    <AnimatePresence initial={false}>
      <motion.div key="pane">{list(entries)}</motion.div>
    </AnimatePresence>
  );
  const first = entry('first');
  const { rerender } = render(pane([first]));
  expect(screen.getByRole('listitem')).not.toHaveAttribute('style');
  rerender(pane([first, entry('second', { createdAt: new Date(2026, 10, 19, 10).toISOString() })]));
  const [arrived, there] = screen.getAllByRole('listitem');
  expect(arrived).toHaveStyle({ height: '0px', overflow: 'clip' });
  expect(there).not.toHaveAttribute('style');
});

it('marks a token’s change with an icon that a tap spells out', () => {
  show([entry('agent', { viaTokenName: 'Release agent' })]);
  const row = screen.getByRole('listitem');
  expect(row).not.toHaveTextContent('Release agent');
  const mark = within(row).getByRole('button', { name: 'Via Release agent' });
  expect(mark).toHaveAttribute('data-history-source', 'token');
  fireEvent.click(mark);
  expect(mark).toHaveAttribute('aria-expanded', 'true');
  expect(row).toHaveTextContent('Via Release agent');
});

it('leaves GitHub’s change to its mark, and names other people', () => {
  show([
    entry('github', { userId: null, viaTokenName: 'GitHub' }),
    entry('other', { userId: 'someone' }),
    entry('own'),
  ]);
  const [own, other, github] = screen.getAllByRole('listitem');
  expect(within(github!).getByRole('button', { name: 'Via GitHub' })).toHaveAttribute(
    'data-history-source',
    'github',
  );
  expect(github).not.toHaveTextContent('member');
  expect(other).toHaveTextContent('Another member');
  expect(own).not.toHaveTextContent('You');
  expect(within(own!).queryByRole('button')).toBeNull();
});

it('keeps a refusal plain and its description recoverable', () => {
  const refused = entry('refused', {
    changes: [
      change({}),
      change({
        field: 'description',
        previous: 'v1',
        requested: 'v2',
        applied: false,
        reason: 'stale',
        rejectedDocument: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Mine', styles: {} }] },
        ],
      }),
    ],
  });
  show([refused]);
  const row = screen.getByRole('listitem');
  expect(row).toHaveTextContent('Description Not applied');
  expect(row).toHaveTextContent('Kept the existing description · changed before this synced');
  expect(row.querySelector('[data-history-node]')).toHaveAttribute('data-history-node', 'refused');
  fireEvent.click(within(row).getByRole('button', { name: 'Recover description' }));
  expect(onRecover).toHaveBeenCalledWith(refused);
});

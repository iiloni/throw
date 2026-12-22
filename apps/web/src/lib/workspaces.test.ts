import type { Workspace } from '@throw/shared';
import { beforeEach, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => {
  const rows = new Map<string, Workspace>();
  return {
    rows,
    collection: {
      values: () => rows.values(),
      has: (id: string) => rows.has(id),
      insert: vi.fn((row: Workspace) => rows.set(row.id, row)),
      update: vi.fn((id: string, change: (draft: Workspace) => void) => {
        const draft = { ...rows.get(id)! };
        change(draft);
        rows.set(id, draft);
      }),
      delete: vi.fn((id: string) => rows.delete(id)),
    },
    write: vi.fn((change: () => void) => change()),
  };
});
vi.mock('./collections', () => ({
  workspacesCollection: store.collection,
  write: store.write,
}));

import { deleteWorkspace, moveWorkspace, workspacesInOrder } from './workspaces';

const workspace = (id: string, position: string): Workspace => ({ id, name: id, position });

beforeEach(() => {
  store.rows.clear();
  vi.clearAllMocks();
  for (const row of [workspace('w1', 'a0'), workspace('w2', 'a1'), workspace('w3', 'a2')])
    store.rows.set(row.id, row);
});

it('orders workspaces by position, and by id where two share one', () => {
  const twin = workspace('w0', 'a1');
  expect(workspacesInOrder([...store.rows.values(), twin]).map((row) => row.id)).toEqual([
    'w1',
    'w0',
    'w2',
    'w3',
  ]);
});

it('moves a workspace between its new neighbours in one write', () => {
  const [w1, w2] = [store.rows.get('w1')!, store.rows.get('w2')!];
  moveWorkspace('w3', w1, w2);
  expect(store.write).toHaveBeenCalledOnce();
  expect(workspacesInOrder(store.rows.values()).map((row) => row.id)).toEqual(['w1', 'w3', 'w2']);
  moveWorkspace('w1', store.rows.get('w2')!, null);
  expect(workspacesInOrder(store.rows.values()).map((row) => row.id)).toEqual(['w3', 'w2', 'w1']);
});

it('deletes a workspace through the outbox, and ignores one already gone', () => {
  deleteWorkspace('w2');
  expect(store.write).toHaveBeenCalledOnce();
  expect(store.collection.delete).toHaveBeenCalledExactlyOnceWith('w2');
  deleteWorkspace('w2');
  moveWorkspace('w2', null, null);
  expect(store.write).toHaveBeenCalledOnce();
});

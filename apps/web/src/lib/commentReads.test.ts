import type { PendingMutation, Transaction } from '@tanstack/react-db';
import type { CommentRead, Task } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// As in `taskRelations.test.ts`: real collections in memory, and writes that are never sent.
const fake = vi.hoisted(() => ({
  written: [] as Transaction[],
  supported: true,
  persist: async () => {},
}));
vi.mock('./collections', async () => {
  const { createCollection, createTransaction, localOnlyCollectionOptions } = await import(
    '@tanstack/react-db'
  );
  return {
    signedInUserId: 'me',
    tasksCollection: createCollection(
      localOnlyCollectionOptions<Task, string>({ id: 'tasks', getKey: (row) => row.id }),
    ),
    commentReadsCollection: createCollection(
      localOnlyCollectionOptions<CommentRead, string>({
        id: 'comment-reads',
        getKey: (row) => row.taskId,
      }),
    ),
    useCommentReads: () => new Map(),
    write(mutate: () => void) {
      const transaction = createTransaction({ autoCommit: false, mutationFn: fake.persist });
      transaction.mutate(mutate);
      fake.written.push(transaction);
      void transaction.commit().catch(() => {});
      return transaction;
    },
  };
});
vi.mock('./compatibility', () => ({
  commentReadsSupported: () => fake.supported,
  useCommentReadsSupport: () => fake.supported,
}));

const { commentReadsCollection, tasksCollection } = await import('./collections');
const { markCommentsRead, shareCommentsSeen } = await import('./commentReads');
const { commentsSeenKey } = await import('./commentsSeen');

const id = (n: number) => `0199a0a0-0000-7000-8000-${String(n).padStart(12, '0')}`;
const WORKSPACE = id(10);
const [A, B, GONE] = [id(1), id(2), id(3)];
for (const task of [A, B]) tasksCollection.insert({ id: task, workspaceId: WORKSPACE } as Task);
const at = (day: number) => Date.parse(`2026-12-0${day}T00:00:00.000Z`);

function mutations() {
  return fake.written.flatMap(
    (transaction) => transaction.mutations as unknown as PendingMutation<CommentRead>[],
  );
}

beforeEach(() => {
  fake.written.length = 0;
  fake.supported = true;
  fake.persist = async () => {};
  localStorage.clear();
});
afterEach(() => {
  // Undo the optimistic rows, so each test starts with none.
  for (const transaction of fake.written)
    if (transaction.state === 'pending' || transaction.state === 'persisting')
      transaction.rollback();
  if (commentReadsCollection.has(B)) commentReadsCollection.delete(B);
});

describe('comment reads across devices', () => {
  it('writes a task’s read time forward only, with its workspace', () => {
    markCommentsRead(A, at(2));
    expect(commentReadsCollection.get(A)).toMatchObject({
      taskId: A,
      userId: 'me',
      workspaceId: WORKSPACE,
      readAt: '2026-12-02T00:00:00.000Z',
    });
    markCommentsRead(A, at(1));
    markCommentsRead(A, at(2));
    expect(fake.written).toHaveLength(1);
    markCommentsRead(A, at(3));
    expect(mutations().map((mutation) => mutation.type)).toEqual(['insert', 'update']);
    expect(commentReadsCollection.get(A)?.readAt).toBe('2026-12-03T00:00:00.000Z');
  });

  it('writes nothing for an older server, a task not on the device or no comments', () => {
    fake.supported = false;
    markCommentsRead(A, at(2));
    fake.supported = true;
    markCommentsRead(GONE, at(2));
    markCommentsRead(A, Number.NEGATIVE_INFINITY);
    expect(fake.written).toHaveLength(0);
  });

  it('shares what the device read before, once, in one write', async () => {
    const key = commentsSeenKey('me')!;
    localStorage.setItem(
      key,
      JSON.stringify({ since: at(1), tasks: { [A]: at(4), [B]: at(2), [GONE]: at(3) } }),
    );
    // B was already read further on another device.
    commentReadsCollection.insert({
      taskId: B,
      workspaceId: WORKSPACE,
      userId: 'me',
      readAt: new Date(at(3)).toISOString(),
    });
    await shareCommentsSeen('me');
    expect(fake.written).toHaveLength(1);
    expect(mutations().map((mutation) => [mutation.key, mutation.modified.readAt])).toEqual([
      [A, '2026-12-04T00:00:00.000Z'],
    ]);
    await shareCommentsSeen('me');
    expect(fake.written).toHaveLength(1);
  });

  it('waits for a server that keeps read state before sharing', async () => {
    localStorage.setItem(
      commentsSeenKey('me')!,
      JSON.stringify({ since: at(1), tasks: { [A]: at(4) } }),
    );
    fake.supported = false;
    await shareCommentsSeen('me');
    expect(fake.written).toHaveLength(0);
    fake.supported = true;
    await shareCommentsSeen('me');
    expect(fake.written).toHaveLength(1);
  });

  it('retries sharing if the outbox could not save the batch', async () => {
    localStorage.setItem(
      commentsSeenKey('me')!,
      JSON.stringify({ since: at(1), tasks: { [A]: at(4) } }),
    );
    fake.persist = async () => {
      throw new Error('Server unreachable');
    };
    await shareCommentsSeen('me');
    fake.persist = async () => {};
    await shareCommentsSeen('me');
    expect(fake.written).toHaveLength(2);
  });
});

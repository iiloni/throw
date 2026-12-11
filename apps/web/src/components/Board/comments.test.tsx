import { render, screen, within } from '@testing-library/react';
import type { Comment, TaskGithubLink } from '@throw/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { type CommentsSeen, withTaskSeen } from '@/lib/commentsSeen';
import { type TaskBlocker, TaskBlockersContext } from './blockers';
import {
  commentCountsByTask,
  commentMarkLabel,
  isUnreadComment,
  type TaskCommentCount,
  TaskCommentsContext,
} from './comments';
import { drag } from './drag';
import { TaskPullRequestsContext } from './githubLinks';
import type { BoardData, Project, Task } from './model';
import { board, initialBoard } from './state';
import { TaskCard } from './TaskCard';

const me = 'user-me';
const other = 'user-other';
let next = 0;

function comment(taskId: string, createdAt: string | null, extra: Partial<Comment> = {}): Comment {
  next += 1;
  return {
    id: `0199a0a0-0000-7000-8000-${String(next).padStart(12, '0')}`,
    workspaceId: 'w',
    projectId: 'p',
    taskId,
    userId: other,
    viaTokenName: null,
    body: [],
    createdAt,
    editedAt: null,
    ...extra,
  };
}

const at = (time: string) => Date.parse(`2026-12-0${time}T00:00:00.000Z`);
const day = (time: string) => `2026-12-0${time}T00:00:00.000Z`;

describe('comment counts', () => {
  const seen: CommentsSeen = { since: at('2'), tasks: {} };

  it('counts each commented task and leaves others out, hiding their mark', () => {
    const counts = commentCountsByTask(
      [comment('a', day('1')), comment('a', day('1')), comment('b', day('1'))],
      me,
      seen,
    );
    expect(counts.get('a')).toEqual({ total: 2, unread: 0 });
    expect(counts.get('b')).toEqual({ total: 1, unread: 0 });
    expect(counts.has('c')).toBe(false);
  });

  it('marks comments after the last read as new, unless they are the reader’s own', () => {
    const counts = commentCountsByTask(
      [
        comment('a', day('1')),
        comment('a', day('3')),
        comment('a', day('3'), { userId: me }),
        comment('a', null, { userId: me }),
      ],
      me,
      seen,
    );
    expect(counts.get('a')).toEqual({ total: 4, unread: 1 });
  });

  it('marks an agent’s comment through the reader’s own token as new', () => {
    const agent = comment('a', day('3'), { userId: me, viaTokenName: 'Throw Orchestrator' });
    expect(isUnreadComment(agent, me, at('2'))).toBe(true);
    expect(commentCountsByTask([agent], me, seen).get('a')?.unread).toBe(1);
  });

  it('marks nothing new before the device keeps a record', () => {
    expect(commentCountsByTask([comment('a', day('3'))], me, null).get('a')).toEqual({
      total: 1,
      unread: 0,
    });
  });

  it('clears a task’s new comments once they are read, and only that task’s', () => {
    const comments = [comment('a', day('3')), comment('b', day('3'))];
    const read = withTaskSeen(seen, 'a', at('3'));
    const counts = commentCountsByTask(comments, me, read);
    expect(counts.get('a')?.unread).toBe(0);
    expect(counts.get('b')?.unread).toBe(1);
    // A later remote comment is new again.
    const later = commentCountsByTask([...comments, comment('a', day('4'))], me, read);
    expect(later.get('a')).toEqual({ total: 2, unread: 1 });
  });

  it('clears a task read on another device, and keeps what this device already read', () => {
    const comments = [comment('a', day('3')), comment('b', day('3')), comment('c', day('5'))];
    // Another device read `a` up to its comment; this one read `c`; `b` is read nowhere.
    const reads = new Map([
      ['a', at('3')],
      ['c', at('1')],
    ]);
    const local = withTaskSeen(seen, 'c', at('5'));
    const counts = commentCountsByTask(comments, me, local, reads);
    expect(counts.get('a')?.unread).toBe(0);
    expect(counts.get('b')?.unread).toBe(1);
    expect(counts.get('c')?.unread).toBe(0);
    // Synced reads never light up what the device counted as read before it started.
    expect(
      commentCountsByTask([comment('d', day('1'))], me, seen, new Map([['d', 0]])).get('d')?.unread,
    ).toBe(0);
  });

  it('names the count and what is new', () => {
    expect(commentMarkLabel({ total: 1, unread: 0 })).toBe('1 comment');
    expect(commentMarkLabel({ total: 3, unread: 1 })).toBe('3 comments, 1 new');
  });
});

function makeProject(): Project {
  return {
    id: 'app',
    key: 'APP',
    name: 'App',
    color: 'teal',
    icon: null,
    statuses: [{ id: 'working', name: 'Working', category: 'active', isDefault: true }],
    tags: [],
    priorityNames: [null, null, null, null, null],
  };
}

function makeTask(id: string, number: number, extra: Partial<Task> = {}): Task {
  return {
    id,
    number,
    title: `Task ${number}`,
    statusId: 'working',
    priority: 3,
    size: null,
    position: `a${number}`,
    primaryTagId: null,
    secondaryTagIds: [],
    parentId: null,
    closedAt: null,
    ...extra,
  };
}

const blocker: TaskBlocker = {
  id: 'other',
  identifier: 'APP-9',
  projectId: 'app',
  projectName: 'App',
  statusId: 'working',
  category: 'active',
  parentId: null,
  parentStatusId: null,
  parentCategory: null,
};

const pull: TaskGithubLink = {
  id: '0199a0a0-0000-7000-8000-000000000999',
  workspaceId: 'w',
  projectId: 'app',
  taskId: 'sub',
  repo: 'org/repo',
  kind: 'pr',
  number: 181,
  url: 'https://github.com/org/repo/pull/181',
  title: 'Fix',
  state: 'open',
  reviewDecision: null,
  checksSummary: null,
  branch: null,
  mergeCommitSha: null,
  mergedAt: null,
  createdAt: day('1'),
  updatedAt: day('1'),
};

function renderCard(task: Task, counts: ReadonlyMap<string, TaskCommentCount> | null) {
  return render(
    <TooltipProvider>
      <TaskBlockersContext.Provider value={new Map([['sub', [blocker]]])}>
        <TaskPullRequestsContext.Provider value={new Map([['sub', [pull]]])}>
          <TaskCommentsContext.Provider value={counts}>
            <TaskCard task={task} />
          </TaskCommentsContext.Provider>
        </TaskPullRequestsContext.Provider>
      </TaskBlockersContext.Provider>
    </TooltipProvider>,
  );
}

describe('the card comment mark', () => {
  const parent = makeTask('parent', 1, { title: 'A parent with a rather long title' });
  const sub = makeTask('sub', 2, { parentId: 'parent', title: 'Blocked subtask' });

  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width >= 48rem)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
    }));
    const data: BoardData = { project: makeProject(), tasks: [parent, sub] };
    board.set({ ...initialBoard([data]), subtasksAsCards: true });
    drag.set(null);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is left out with no comments, and in the prototype', () => {
    renderCard(sub, new Map());
    expect(document.querySelector('[data-comment-mark]')).toBeNull();
    renderCard(sub, null);
    expect(document.querySelector('[data-comment-mark]')).toBeNull();
  });

  it('shows the total quietly when everything is read', () => {
    renderCard(sub, new Map([['sub', { total: 3, unread: 0 }]]));
    const mark = screen.getByRole('img', { name: '3 comments' });
    expect(mark).toHaveTextContent('3');
    expect(mark).toHaveAttribute('data-comment-mark', 'read');
    expect(mark).not.toHaveAttribute('data-color');
  });

  it('takes the accent, at the same width, when something is new', () => {
    renderCard(sub, new Map([['sub', { total: 3, unread: 1 }]]));
    const mark = screen.getByRole('img', { name: '3 comments, 1 new' });
    expect(mark).toHaveTextContent(/^3$/);
    expect(mark).toHaveAttribute('data-comment-mark', 'unread');
    expect(mark).toHaveClass('text-tint-accent', 'shrink-0');
  });

  it('sits between the fixed marks and the parent pill, which alone gives way', () => {
    renderCard(sub, new Map([['sub', { total: 12, unread: 2 }]]));
    const card = screen.getByRole('article', { name: 'APP-2 Blocked subtask' });
    const footer = within(card).getByText('APP-2').parentElement!;
    const order = [
      ...footer.querySelectorAll(
        '[data-blocked], [data-github-mark], [data-comment-mark], [data-parent-mark]',
      ),
    ].map((element) =>
      element.hasAttribute('data-blocked')
        ? 'blocked'
        : element.hasAttribute('data-github-mark')
          ? 'pull'
          : element.hasAttribute('data-comment-mark')
            ? 'comments'
            : 'parent',
    );
    expect(order).toEqual(['blocked', 'pull', 'comments', 'parent']);
    // The footer stays one line: fixed marks hold their width and the parent pill truncates.
    expect(footer).not.toHaveClass('flex-wrap');
    const pill = footer.querySelector('[data-parent-mark]')!;
    expect(pill).toHaveClass('min-w-0');
    expect(pill.querySelector('.truncate')).toHaveTextContent('A parent with a rather long title');
  });
});
